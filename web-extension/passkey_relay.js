'use strict';

(function initPasskeyRelay() {
    const REQUEST_EVENT = 'gopassbridge:passkey:request';
    const CANCEL_EVENT = 'gopassbridge:passkey:cancel';
    const RESPONSE_EVENT = 'gopassbridge:passkey:response';
    const PASSKEY_PORT_NAME = 'passkey';
    const INSTALLED_FLAG = Symbol.for('gopassbridge.passkey.relay.installed');

    function installPasskeyRelay(win, doc) {
        if (doc[INSTALLED_FLAG]) {
            return false;
        }
        Object.defineProperty(doc, INSTALLED_FLAG, { value: true });

        const activePorts = new Map();

        function sendPageResponse(payload) {
            doc.dispatchEvent(
                new win.CustomEvent(RESPONSE_EVENT, {
                    detail: JSON.stringify(payload),
                })
            );
        }

        function isPolicyAllowed(feature) {
            const policy = doc.permissionsPolicy || doc.featurePolicy;
            if (!policy || typeof policy.allowsFeature !== 'function') {
                return true;
            }
            return Boolean(policy.allowsFeature(feature));
        }

        function isDocumentAllowed(method) {
            const feature = method === 'create' ? 'publickey-credentials-create' : 'publickey-credentials-get';
            return (
                Boolean(win.isSecureContext) &&
                (typeof doc.hasFocus !== 'function' || doc.hasFocus()) &&
                (!doc.visibilityState || doc.visibilityState === 'visible') &&
                isPolicyAllowed(feature)
            );
        }

        function onRequest(event) {
            if (typeof event.detail !== 'string') {
                return;
            }

            let msg;
            try {
                msg = JSON.parse(event.detail);
            } catch (_) {
                return;
            }

            if (
                !msg ||
                typeof msg.requestId !== 'string' ||
                (msg.method !== 'create' && msg.method !== 'get') ||
                !msg.options ||
                typeof msg.options !== 'object'
            ) {
                return;
            }

            const { requestId, method, options } = msg;

            if (!isDocumentAllowed(method)) {
                sendPageResponse({ requestId, action: 'fallback' });
                return;
            }

            let port;
            try {
                port = browser.runtime.connect({ name: PASSKEY_PORT_NAME });
            } catch (_) {
                sendPageResponse({ requestId, action: 'fallback' });
                return;
            }

            let responded = false;
            activePorts.set(requestId, port);

            port.onMessage.addListener((response) => {
                responded = true;
                activePorts.delete(requestId);
                port.disconnect();

                const safePayload = {
                    requestId,
                    action: response?.action || 'fallback',
                };
                if (safePayload.action === 'resolve' && response.credential) {
                    safePayload.credential = response.credential;
                } else if (safePayload.action === 'reject' && typeof response.errorName === 'string') {
                    safePayload.errorName = response.errorName;
                }
                sendPageResponse(safePayload);
            });

            port.onDisconnect.addListener(() => {
                activePorts.delete(requestId);
                if (!responded) {
                    sendPageResponse({ requestId, action: 'fallback' });
                }
            });

            port.postMessage({
                type: method === 'create' ? 'PASSKEY_CREATE' : 'PASSKEY_GET',
                options,
            });
            // Tell the interceptor to wait for this port's asynchronous result.
            event.preventDefault();
        }

        function onCancel(event) {
            if (typeof event.detail !== 'string') {
                return;
            }

            let msg;
            try {
                msg = JSON.parse(event.detail);
            } catch (_) {
                return;
            }

            if (!msg || typeof msg.requestId !== 'string') {
                return;
            }

            const port = activePorts.get(msg.requestId);
            if (port) {
                activePorts.delete(msg.requestId);
                port.disconnect();
            }
        }

        doc.addEventListener(REQUEST_EVENT, onRequest);
        doc.addEventListener(CANCEL_EVENT, onCancel);
        return true;
    }

    installPasskeyRelay(globalThis, document);

    try {
        module.exports = {
            installPasskeyRelay,
            REQUEST_EVENT,
            CANCEL_EVENT,
            RESPONSE_EVENT,
            PASSKEY_PORT_NAME,
        };
    } catch (_) {}
})();
