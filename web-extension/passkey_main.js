'use strict';

(function initPasskeyMain() {
    const REQUEST_EVENT = 'gopassbridge:passkey:request';
    const CANCEL_EVENT = 'gopassbridge:passkey:cancel';
    const RESPONSE_EVENT = 'gopassbridge:passkey:response';
    const INSTALLED_FLAG = Symbol.for('gopassbridge.passkey.installed');

    function installPasskeyInterceptor(win, doc) {
        if (!win?.navigator?.credentials || win.navigator.credentials[INSTALLED_FLAG]) {
            return false;
        }

        const credentials = win.navigator.credentials;
        const origCreate = credentials.create.bind(credentials);
        const origGet = credentials.get.bind(credentials);

        // Capture built-ins before page scripts can monkey-patch them.
        const PromiseRef = win.Promise;
        const DOMExceptionRef = win.DOMException;
        const TypeErrorRef = win.TypeError;
        const ArrayBufferRef = win.ArrayBuffer;
        const isView = ArrayBufferRef.isView;
        const Uint8ArrayRef = win.Uint8Array;
        const CustomEventRef = win.CustomEvent;
        const AbortSignalRef = win.AbortSignal;
        const JSONStringify = win.JSON.stringify;
        const JSONParse = win.JSON.parse;
        const btoaRef = win.btoa.bind(win);
        const atobRef = win.atob.bind(win);
        const getRandomValues = win.crypto.getRandomValues.bind(win.crypto);
        const ObjectCreate = win.Object.create;
        const ObjectGetOwnPropertyNames = win.Object.getOwnPropertyNames;
        const ObjectGetPrototypeOf = win.Object.getPrototypeOf;
        const ObjectDefineProperty = win.Object.defineProperty;
        const ObjectDefineProperties = win.Object.defineProperties;
        const ObjectToString = win.Object.prototype.toString;
        const ArrayFrom = win.Array.from;
        const dispatchDocumentEvent = doc.dispatchEvent.bind(doc);
        const addDocumentListener = doc.addEventListener.bind(doc);
        const removeDocumentListener = doc.removeEventListener.bind(doc);

        let pendingRequestId = null;

        function generateRequestId() {
            const bytes = new Uint8ArrayRef(16);
            getRandomValues(bytes);
            let hex = '';
            for (let i = 0; i < bytes.length; i++) {
                hex += bytes[i].toString(16).padStart(2, '0');
            }
            return hex;
        }

        function bufferSourceToBase64Url(value) {
            let bytes;
            if (value instanceof ArrayBufferRef || ObjectToString.call(value) === '[object ArrayBuffer]') {
                bytes = new Uint8ArrayRef(value);
            } else if (isView(value)) {
                bytes = new Uint8ArrayRef(value.buffer, value.byteOffset, value.byteLength);
            } else {
                return null;
            }

            let binary = '';
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
            }
            return btoaRef(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        }

        function base64UrlToArrayBuffer(str) {
            const padded = str.replace(/-/g, '+').replace(/_/g, '/');
            const padLen = (4 - (padded.length % 4)) % 4;
            const binary = atobRef(padded + '='.repeat(padLen));
            const bytes = new Uint8ArrayRef(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
            return bytes.buffer;
        }

        function serializeDescriptors(list) {
            const result = [];
            for (const item of ArrayFrom(list)) {
                const id = bufferSourceToBase64Url(item.id);
                if (id === null) {
                    return null;
                }
                const desc = { type: String(item.type), id };
                if (item.transports !== undefined) {
                    desc.transports = ArrayFrom(item.transports, String);
                }
                result.push(desc);
            }
            return result;
        }

        // Web IDL also reads inherited and non-enumerable dictionary members.
        // Leave custom prototypes and unsupported extensions to the browser.
        function supportsExtensions(extensions, method) {
            if (!extensions) {
                return true;
            }
            const prototype = ObjectGetPrototypeOf(extensions);
            if (prototype !== null && prototype !== win.Object.prototype) {
                return false;
            }
            // Chromium's WebAuthn JSON parsers materialize these two defaults
            // even for an empty extensions dictionary.
            return ObjectGetOwnPropertyNames(extensions).every((key) => {
                if (key === 'credProps') {
                    return method === 'create' || extensions.credProps === false;
                }
                return key === 'enforceCredentialProtectionPolicy' && extensions[key] === false;
            });
        }

        function serializeCreationOptions(pk) {
            try {
                if (!supportsExtensions(pk.extensions, 'create')) {
                    return null;
                }
                if (!pk.rp || typeof pk.rp !== 'object' || !pk.user || typeof pk.user !== 'object') {
                    return null;
                }
                if (pk.user.name === undefined || pk.user.displayName === undefined || pk.rp.name === undefined) {
                    return null;
                }
                const challenge = bufferSourceToBase64Url(pk.challenge);
                const userId = bufferSourceToBase64Url(pk.user.id);
                if (challenge === null || userId === null) {
                    return null;
                }

                const rp = { name: String(pk.rp.name) };
                if (pk.rp.id !== undefined) {
                    rp.id = String(pk.rp.id);
                }

                const out = {
                    rp,
                    user: {
                        id: userId,
                        name: String(pk.user.name),
                        displayName: String(pk.user.displayName),
                    },
                    challenge,
                    pubKeyCredParams: ArrayFrom(pk.pubKeyCredParams, (p) => ({
                        type: String(p.type),
                        alg: p.alg | 0,
                    })),
                };

                if (pk.timeout !== undefined) {
                    out.timeout = pk.timeout >>> 0;
                }

                if (pk.excludeCredentials !== undefined) {
                    const excluded = serializeDescriptors(pk.excludeCredentials);
                    if (excluded === null) {
                        return null;
                    }
                    out.excludeCredentials = excluded;
                }

                if (pk.authenticatorSelection && typeof pk.authenticatorSelection === 'object') {
                    const sel = {};
                    if (pk.authenticatorSelection.authenticatorAttachment !== undefined) {
                        sel.authenticatorAttachment = String(pk.authenticatorSelection.authenticatorAttachment);
                    }
                    if (pk.authenticatorSelection.residentKey !== undefined) {
                        sel.residentKey = String(pk.authenticatorSelection.residentKey);
                    }
                    if (pk.authenticatorSelection.requireResidentKey !== undefined) {
                        sel.requireResidentKey = Boolean(pk.authenticatorSelection.requireResidentKey);
                    }
                    if (pk.authenticatorSelection.userVerification !== undefined) {
                        sel.userVerification = String(pk.authenticatorSelection.userVerification);
                    }
                    out.authenticatorSelection = sel;
                }

                if (pk.hints !== undefined) {
                    out.hints = ArrayFrom(pk.hints, String);
                }
                if (pk.attestation !== undefined) {
                    out.attestation = String(pk.attestation);
                }
                if (pk.attestationFormats !== undefined) {
                    out.attestationFormats = ArrayFrom(pk.attestationFormats, String);
                }
                if (pk.extensions?.credProps !== undefined) {
                    out.extensions = { credProps: Boolean(pk.extensions.credProps) };
                }

                return out;
            } catch (_) {
                return null;
            }
        }

        function serializeRequestOptions(pk) {
            try {
                if (!supportsExtensions(pk.extensions, 'get')) {
                    return null;
                }
                const challenge = bufferSourceToBase64Url(pk.challenge);
                if (challenge === null) {
                    return null;
                }

                const out = { challenge };

                if (pk.timeout !== undefined) {
                    out.timeout = pk.timeout >>> 0;
                }
                if (pk.rpId !== undefined) {
                    out.rpId = String(pk.rpId);
                }
                if (pk.allowCredentials !== undefined) {
                    const allowed = serializeDescriptors(pk.allowCredentials);
                    if (allowed === null) {
                        return null;
                    }
                    out.allowCredentials = allowed;
                }
                if (pk.userVerification !== undefined) {
                    out.userVerification = String(pk.userVerification);
                }
                if (pk.hints !== undefined) {
                    out.hints = ArrayFrom(pk.hints, String);
                }

                return out;
            } catch (_) {
                return null;
            }
        }

        function buildCredential(method, json) {
            const credProto = win.PublicKeyCredential ? win.PublicKeyCredential.prototype : win.Object.prototype;
            const rawId = base64UrlToArrayBuffer(json.rawId);
            const clientDataJSON = base64UrlToArrayBuffer(json.response.clientDataJSON);
            const clientExtensionResults = json.clientExtensionResults || {};
            const serializedJson = JSONStringify(json);
            const serializedExtensions = JSONStringify(clientExtensionResults);

            let responseObj;
            if (method === 'create') {
                const respProto = win.AuthenticatorAttestationResponse
                    ? win.AuthenticatorAttestationResponse.prototype
                    : win.Object.prototype;
                const attestationObject = base64UrlToArrayBuffer(json.response.attestationObject);
                const authenticatorData = base64UrlToArrayBuffer(json.response.authenticatorData);
                const publicKey = json.response.publicKey ? base64UrlToArrayBuffer(json.response.publicKey) : null;
                const publicKeyAlgorithm = json.response.publicKeyAlgorithm;
                const transports = ArrayFrom(json.response.transports || []);

                responseObj = ObjectCreate(respProto);
                ObjectDefineProperties(responseObj, {
                    clientDataJSON: { value: clientDataJSON, enumerable: true },
                    attestationObject: { value: attestationObject, enumerable: true },
                    getTransports: {
                        value: function getTransports() {
                            return transports.slice();
                        },
                        enumerable: true,
                    },
                    getAuthenticatorData: {
                        value: function getAuthenticatorData() {
                            return authenticatorData.slice(0);
                        },
                        enumerable: true,
                    },
                    getPublicKey: {
                        value: function getPublicKey() {
                            return publicKey ? publicKey.slice(0) : null;
                        },
                        enumerable: true,
                    },
                    getPublicKeyAlgorithm: {
                        value: function getPublicKeyAlgorithm() {
                            return publicKeyAlgorithm;
                        },
                        enumerable: true,
                    },
                });
            } else {
                const respProto = win.AuthenticatorAssertionResponse
                    ? win.AuthenticatorAssertionResponse.prototype
                    : win.Object.prototype;
                const authenticatorData = base64UrlToArrayBuffer(json.response.authenticatorData);
                const signature = base64UrlToArrayBuffer(json.response.signature);
                const userHandle = json.response.userHandle ? base64UrlToArrayBuffer(json.response.userHandle) : null;

                responseObj = ObjectCreate(respProto);
                ObjectDefineProperties(responseObj, {
                    clientDataJSON: { value: clientDataJSON, enumerable: true },
                    authenticatorData: { value: authenticatorData, enumerable: true },
                    signature: { value: signature, enumerable: true },
                    userHandle: { value: userHandle, enumerable: true },
                });
            }

            const cred = ObjectCreate(credProto);
            ObjectDefineProperties(cred, {
                id: { value: json.id, enumerable: true },
                rawId: { value: rawId, enumerable: true },
                type: { value: json.type, enumerable: true },
                authenticatorAttachment: { value: json.authenticatorAttachment || null, enumerable: true },
                response: { value: responseObj, enumerable: true },
                getClientExtensionResults: {
                    value: function getClientExtensionResults() {
                        return JSONParse(serializedExtensions);
                    },
                    enumerable: true,
                },
                toJSON: {
                    value: function toJSON() {
                        return JSONParse(serializedJson);
                    },
                    enumerable: true,
                },
            });

            return cred;
        }

        function isPermissionsPolicyAllowed(feature) {
            const policy = doc.permissionsPolicy || doc.featurePolicy;
            if (!policy || typeof policy.allowsFeature !== 'function') {
                return true;
            }
            return Boolean(policy.allowsFeature(feature));
        }

        function makeAbortError(signal) {
            if (signal.reason !== undefined) {
                return signal.reason;
            }
            return new DOMExceptionRef('The operation was aborted.', 'AbortError');
        }

        function makeRejection(errorName) {
            if (errorName === 'TypeError') {
                return new TypeErrorRef('Invalid WebAuthn options.');
            }
            return new DOMExceptionRef('', errorName || 'NotAllowedError');
        }

        function handleCall(method, options, origFn) {
            if (
                !options ||
                typeof options !== 'object' ||
                !options.publicKey ||
                typeof options.publicKey !== 'object'
            ) {
                return origFn(options);
            }

            if (
                options.mediation === 'conditional' ||
                options.mediation === 'silent' ||
                options.uiMode === 'immediate'
            ) {
                return origFn(options);
            }

            const signal = options.signal;
            if (signal !== undefined && AbortSignalRef && !(signal instanceof AbortSignalRef)) {
                return origFn(options);
            }

            const feature = method === 'create' ? 'publickey-credentials-create' : 'publickey-credentials-get';
            if (
                !win.isSecureContext ||
                (typeof doc.hasFocus === 'function' && !doc.hasFocus()) ||
                (doc.visibilityState && doc.visibilityState !== 'visible') ||
                !isPermissionsPolicyAllowed(feature) ||
                pendingRequestId !== null
            ) {
                return origFn(options);
            }

            if (signal?.aborted) {
                return PromiseRef.reject(makeAbortError(signal));
            }

            const serializedOptions =
                method === 'create'
                    ? serializeCreationOptions(options.publicKey)
                    : serializeRequestOptions(options.publicKey);

            if (!serializedOptions) {
                return origFn(options);
            }

            const requestId = generateRequestId();
            pendingRequestId = requestId;

            return new PromiseRef((resolve, reject) => {
                function cleanup() {
                    removeDocumentListener(RESPONSE_EVENT, onResponse);
                    if (signal) {
                        signal.removeEventListener('abort', onAbort);
                    }
                    pendingRequestId = null;
                }

                function onAbort() {
                    cleanup();
                    dispatchDocumentEvent(
                        new CustomEventRef(CANCEL_EVENT, {
                            detail: JSONStringify({ requestId }),
                        })
                    );
                    reject(makeAbortError(signal));
                }

                function onResponse(event) {
                    if (typeof event.detail !== 'string') {
                        return;
                    }
                    let msg;
                    try {
                        msg = JSONParse(event.detail);
                    } catch (_) {
                        return;
                    }
                    if (!msg || msg.requestId !== requestId) {
                        return;
                    }

                    cleanup();

                    if (msg.action === 'resolve' && msg.credential) {
                        try {
                            resolve(buildCredential(method, msg.credential));
                        } catch (_) {
                            resolve(origFn(options));
                        }
                        return;
                    }

                    if (msg.action === 'reject') {
                        reject(makeRejection(msg.errorName));
                        return;
                    }

                    resolve(origFn(options));
                }

                addDocumentListener(RESPONSE_EVENT, onResponse);
                if (signal) {
                    signal.addEventListener('abort', onAbort, { once: true });
                }

                // The relay acknowledges a successful handoff synchronously by
                // preventing default. document.open() can remove its listener
                // while leaving this interceptor installed.
                const unhandled = dispatchDocumentEvent(
                    new CustomEventRef(REQUEST_EVENT, {
                        cancelable: true,
                        detail: JSONStringify({
                            requestId,
                            method,
                            options: serializedOptions,
                        }),
                    })
                );
                if (unhandled && pendingRequestId === requestId) {
                    cleanup();
                    resolve(origFn(options));
                }
            });
        }

        ObjectDefineProperty(credentials, INSTALLED_FLAG, { value: true });
        ObjectDefineProperty(credentials, 'create', {
            value: function create(options) {
                return handleCall('create', options, origCreate);
            },
            configurable: true,
            writable: true,
        });
        ObjectDefineProperty(credentials, 'get', {
            value: function get(options) {
                return handleCall('get', options, origGet);
            },
            configurable: true,
            writable: true,
        });

        return true;
    }

    installPasskeyInterceptor(globalThis, document);

    try {
        module.exports = {
            installPasskeyInterceptor,
            REQUEST_EVENT,
            CANCEL_EVENT,
            RESPONSE_EVENT,
        };
    } catch (_) {}
})();
