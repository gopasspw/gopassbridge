'use strict';

const PASSKEY_PORT_NAME = 'passkey';
const PASSKEY_MIN_VERSION = [1, 17, 6];
const PICKER_MAX_WAIT_MS = 5 * 60 * 1000;
const PASSKEY_SCRIPT_IDS = ['gopassbridge-passkey-main', 'gopassbridge-passkey-relay'];
const PASSKEY_MATCHES = ['https://*/*', 'http://localhost/*', 'http://*.localhost/*'];
const PASSKEY_SCRIPTS = [
    {
        id: PASSKEY_SCRIPT_IDS[0],
        matches: PASSKEY_MATCHES,
        js: ['passkey_main.js'],
        runAt: 'document_start',
        allFrames: false,
        world: 'MAIN',
        persistAcrossSessions: true,
    },
    {
        id: PASSKEY_SCRIPT_IDS[1],
        matches: PASSKEY_MATCHES,
        js: ['vendor/browser-polyfill.js', 'passkey_relay.js'],
        runAt: 'document_start',
        allFrames: false,
        world: 'ISOLATED',
        persistAcrossSessions: true,
    },
];
const VALID_WEBAUTHN_ERRORS = new Set([
    'NotAllowedError',
    'InvalidStateError',
    'SecurityError',
    'NotSupportedError',
    'ConstraintError',
    'TypeError',
    'UnknownError',
]);

let activePasskeySession = null;
let passkeyNativeVersionOK = false;
let passkeyScriptSyncQueue = Promise.resolve();

function _generatePickerRequestId() {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

function extractTrustedOrigin(sender) {
    if (!sender?.tab || sender.frameId !== 0) {
        return null;
    }

    // Only older browsers omit origin. An explicit "null" is an opaque origin,
    // even if the document URL itself looks like a trustworthy HTTPS URL.
    const raw = sender.origin === undefined ? sender.url : sender.origin;
    if (!raw) {
        return null;
    }

    let url;
    try {
        url = new URL(raw);
    } catch (_) {
        return null;
    }

    if (url.protocol === 'https:') {
        return url.origin;
    }

    if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname.endsWith('.localhost'))) {
        return url.origin;
    }

    return null;
}

function normalizePasskeyOptions(type, options) {
    const normalized = { ...options };

    if ('timeout' in normalized) {
        if (normalized.timeout === undefined || normalized.timeout === null) {
            delete normalized.timeout;
        } else {
            normalized.timeout = normalized.timeout >>> 0;
        }
    }

    if (type === 'PASSKEY_CREATE' && Array.isArray(normalized.pubKeyCredParams)) {
        normalized.pubKeyCredParams = normalized.pubKeyCredParams.map((p) => ({
            type: String(p.type),
            alg: p.alg | 0,
        }));
    }

    return normalized;
}

function checkPasskeyNativeVersion() {
    if (passkeyNativeVersionOK) {
        return Promise.resolve(true);
    }

    return sendNativeAppMessage({ type: 'getVersion' })
        .then((response) => {
            if (isVersionAtLeast(response, PASSKEY_MIN_VERSION)) {
                passkeyNativeVersionOK = true;
                return true;
            }
            return false;
        })
        .catch(() => false);
}

function mapPasskeyResponse(response) {
    if (response?.warning) {
        showNotificationOnSetting(response.warning);
    }

    if (response?.credential) {
        return { action: 'resolve', credential: response.credential };
    }

    if (response?.fallback) {
        return { action: 'fallback' };
    }

    if (response?.error_name && VALID_WEBAUTHN_ERRORS.has(response.error_name)) {
        return { action: 'reject', errorName: response.error_name };
    }

    return { action: 'fallback' };
}

function sendCancellableNativeMessage(request, session) {
    return new Promise((resolve) => {
        let settled = false;
        let nativePort;

        try {
            nativePort = connectNativeApp();
        } catch (_) {
            resolve({ fallback: true });
            return;
        }

        // Disconnecting locally does not fire our own onDisconnect listener.
        session.cancelNative = () => {
            nativePort.disconnect();
            finish(null);
        };

        function finish(result) {
            if (settled) {
                return;
            }
            settled = true;
            session.cancelNative = null;
            resolve(result);
        }

        nativePort.onMessage.addListener((response) => {
            nativePort.disconnect();
            finish(response);
        });

        nativePort.onDisconnect.addListener(() => {
            finish(session.cancelled ? null : { fallback: true });
        });

        try {
            nativePort.postMessage(request);
        } catch (_) {
            nativePort.disconnect();
            finish({ fallback: true });
        }
    });
}

function openPasskeyPicker(session, data, timeout) {
    const requestId = _generatePickerRequestId();
    const pickerUrl = browser.runtime.getURL(`passkey_picker.html?requestId=${encodeURIComponent(requestId)}`);

    return new Promise((resolve) => {
        let settled = false;
        const deadline = setTimeout(dismiss, Math.min(timeout || PICKER_MAX_WAIT_MS, PICKER_MAX_WAIT_MS));

        function dismiss(result = { action: 'cancel' }) {
            if (picker.windowId !== null) {
                browser.windows.remove(picker.windowId).catch(() => {});
            }
            cleanup(result);
        }

        function cleanup(result) {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(deadline);
            session.cancelNative?.();
            if (picker.onWindowRemoved) {
                browser.windows.onRemoved.removeListener(picker.onWindowRemoved);
            }
            session.picker = null;
            resolve(result);
        }

        const picker = {
            requestId,
            pickerUrl,
            data,
            windowId: null,
            onWindowRemoved: null,
            finish: cleanup,
            dismiss,
        };

        session.picker = picker;

        browser.windows
            .create({
                url: pickerUrl,
                width: 420,
                height: 320,
                type: 'popup',
            })
            .then((popupWindow) => {
                if (session.cancelled || settled) {
                    browser.windows.remove(popupWindow.id).catch(() => {});
                    cleanup({ action: 'cancel' });
                    return;
                }

                picker.windowId = popupWindow.id;
                picker.onWindowRemoved = (windowId) => {
                    if (windowId === popupWindow.id) {
                        cleanup({ action: 'cancel' });
                    }
                };
                browser.windows.onRemoved.addListener(picker.onWindowRemoved);
            })
            .catch(() => {
                cleanup({ action: 'fallback' });
            });
    });
}

function handlePasskeyPickerMessage(message, sender) {
    const picker = activePasskeySession?.picker;
    if (!picker || message.requestId !== picker.requestId || sender?.url !== picker.pickerUrl) {
        return Promise.resolve(null);
    }

    if (message.type === 'PASSKEY_PICKER_GET') {
        return picker.data;
    }
    if (message.type === 'PASSKEY_PICKER_PING') {
        return Promise.resolve({ ok: true });
    }

    picker.finish({
        action: message.action,
        credentialId: message.credentialId,
    });
    return Promise.resolve({ ok: true });
}

function _createPasskeySession(port) {
    const session = {
        port,
        cancelNative: null,
        picker: null,
        cancelled: false,
        cancel() {
            if (session.cancelled) {
                return;
            }
            session.cancelled = true;
            session.cancelNative?.();
            session.picker?.dismiss();
            if (activePasskeySession === session) {
                activePasskeySession = null;
            }
        },
        finish(payload) {
            if (activePasskeySession === session) {
                activePasskeySession = null;
            }
            if (session.cancelled) {
                return;
            }
            try {
                port.postMessage(payload);
            } catch (_) {}
            port.disconnect();
        },
    };

    return session;
}

async function _runPasskeyGet(session, origin, options) {
    // Open the same UI before discovery completes for zero, one or many
    // matches. Neither the focus change nor a page-visible fallback event
    // should tell the site whether a credential exists before user consent.
    const data = sendCancellableNativeMessage({ type: 'passkeyQuery', origin, options }, session).then((response) => {
        // These validation failures precede credential discovery in gopass.
        if (response?.error_name === 'SecurityError' || response?.error_name === 'TypeError') {
            session.picker?.dismiss({ action: 'reject', errorName: response.error_name });
            return null;
        }
        return { origin, candidates: Array.isArray(response?.credentials) ? response.credentials : [] };
    });
    const choice = await openPasskeyPicker(session, data, options.timeout);
    if (session.cancelled) {
        return;
    }
    if (choice.action === 'fallback' || choice.action === 'reject') {
        session.finish(choice);
        return;
    }
    if (choice.action !== 'select' || !choice.credentialId) {
        session.finish({ action: 'reject', errorName: 'NotAllowedError' });
        return;
    }
    const response = await sendCancellableNativeMessage(
        { type: 'passkeyGet', origin, credential_id: choice.credentialId, options },
        session
    );
    if (!session.cancelled) {
        session.finish(mapPasskeyResponse(response));
    }
}

function _runPasskeyCreate(session, origin, options) {
    return sendCancellableNativeMessage({ type: 'passkeyCreate', origin, options }, session).then((res) => {
        if (!session.cancelled) {
            session.finish(mapPasskeyResponse(res));
        }
    });
}

function handlePasskeyConnect(port) {
    if (port.name !== PASSKEY_PORT_NAME) {
        return;
    }

    let handled = false;
    const session = _createPasskeySession(port);

    port.onDisconnect.addListener(() => {
        session.cancel();
    });

    port.onMessage.addListener((message) => {
        if (handled) {
            return;
        }
        handled = true;

        const origin = extractTrustedOrigin(port.sender);
        if (
            !origin ||
            !message ||
            (message.type !== 'PASSKEY_CREATE' && message.type !== 'PASSKEY_GET') ||
            !message.options ||
            typeof message.options !== 'object' ||
            activePasskeySession !== null
        ) {
            session.finish({ action: 'fallback' });
            return;
        }

        let options;
        try {
            options = normalizePasskeyOptions(message.type, message.options);
        } catch (_) {
            session.finish({ action: 'reject', errorName: 'TypeError' });
            return;
        }
        activePasskeySession = session;

        getSettings()
            .then((settings) => {
                if (!settings.usepasskeys || session.cancelled) {
                    session.finish({ action: 'fallback' });
                    return;
                }
                return checkPasskeyNativeVersion().then((supported) => {
                    if (!supported || session.cancelled) {
                        session.finish({ action: 'fallback' });
                        return;
                    }
                    if (message.type === 'PASSKEY_CREATE') {
                        return _runPasskeyCreate(session, origin, options);
                    }
                    return _runPasskeyGet(session, origin, options);
                });
            })
            .catch(() => {
                session.finish({ action: 'fallback' });
            });
    });
}

function _hasRegisteredPasskeyScripts() {
    if (!browser.scripting.getRegisteredContentScripts) {
        return Promise.resolve(false);
    }

    return browser.scripting
        .getRegisteredContentScripts({ ids: PASSKEY_SCRIPT_IDS })
        .then(
            (scripts) =>
                Array.isArray(scripts) && PASSKEY_SCRIPT_IDS.every((id) => scripts.some((script) => script.id === id))
        )
        .catch(() => false);
}

function _doSyncPasskeyContentScripts(options) {
    const force = Boolean(options?.force);

    if (!browser.scripting?.registerContentScripts) {
        return Promise.resolve(false);
    }

    return getSettings()
        .then((settings) => {
            if (!settings.usepasskeys) {
                return browser.scripting
                    .unregisterContentScripts({ ids: PASSKEY_SCRIPT_IDS })
                    .catch(() => {})
                    .then(() => false);
            }

            const checkExisting = force ? Promise.resolve(false) : _hasRegisteredPasskeyScripts();
            return checkExisting.then((alreadyRegistered) => {
                if (alreadyRegistered) {
                    return true;
                }
                return browser.scripting
                    .unregisterContentScripts({ ids: PASSKEY_SCRIPT_IDS })
                    .catch(() => {})
                    .then(() =>
                        browser.scripting.registerContentScripts(PASSKEY_SCRIPTS).then(
                            () => true,
                            (err) => {
                                console.warn('Failed to register passkey content scripts:', err);
                                return false;
                            }
                        )
                    );
            });
        })
        .catch(() => false);
}

function syncPasskeyContentScripts(options) {
    const run = passkeyScriptSyncQueue.then(() => _doSyncPasskeyContentScripts(options));
    passkeyScriptSyncQueue = run;
    return run;
}

function handlePasskeyStorageChange(changes, areaName) {
    if (areaName === 'sync' && 'usepasskeys' in changes) {
        return syncPasskeyContentScripts();
    }
    return Promise.resolve(false);
}

function _handlePasskeyInstalled() {
    return syncPasskeyContentScripts({ force: true });
}

function _handlePasskeyStartup() {
    return syncPasskeyContentScripts();
}

function initPasskeyBackground() {
    browser.runtime.onConnect.addListener(handlePasskeyConnect);
    browser.storage.onChanged.addListener(handlePasskeyStorageChange);

    if (browser.runtime.onInstalled) {
        browser.runtime.onInstalled.addListener(_handlePasskeyInstalled);
    }
    if (browser.runtime.onStartup) {
        browser.runtime.onStartup.addListener(_handlePasskeyStartup);
    }

    return syncPasskeyContentScripts();
}

try {
    module.exports = {
        PASSKEY_PORT_NAME,
        PASSKEY_SCRIPT_IDS,
        PASSKEY_SCRIPTS,
        extractTrustedOrigin,
        normalizePasskeyOptions,
        checkPasskeyNativeVersion,
        mapPasskeyResponse,
        handlePasskeyConnect,
        handlePasskeyPickerMessage,
        handlePasskeyStorageChange,
        syncPasskeyContentScripts,
        initPasskeyBackground,
        _resetState: () => {
            activePasskeySession = null;
            passkeyNativeVersionOK = false;
            passkeyScriptSyncQueue = Promise.resolve();
        },
    };
} catch (_) {}
