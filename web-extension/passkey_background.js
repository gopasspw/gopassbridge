'use strict';

const PASSKEY_PORT_NAME = 'passkey';
const PASSKEY_MIN_VERSION = [1, 17, 6];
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

    const raw = sender.origin && sender.origin !== 'null' ? sender.origin : sender.url;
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
    const normalized = Object.assign({}, options);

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

        session.nativePort = nativePort;

        function finish(result) {
            if (settled) {
                return;
            }
            settled = true;
            session.nativePort = null;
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

function openPasskeyPicker(session, origin, candidates) {
    const requestId = _generatePickerRequestId();
    const pickerUrl = browser.runtime.getURL(`passkey_picker.html?requestId=${encodeURIComponent(requestId)}`);

    return new Promise((resolve) => {
        let settled = false;

        function cleanup(result) {
            if (settled) {
                return;
            }
            settled = true;
            if (picker.onWindowRemoved) {
                browser.windows.onRemoved.removeListener(picker.onWindowRemoved);
            }
            session.picker = null;
            resolve(result);
        }

        const picker = {
            requestId,
            pickerUrl,
            origin,
            candidates,
            windowId: null,
            onWindowRemoved: null,
            finish: cleanup,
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
        return Promise.resolve({
            origin: picker.origin,
            candidates: picker.candidates,
        });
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
        nativePort: null,
        picker: null,
        cancelled: false,
        cancel() {
            if (session.cancelled) {
                return;
            }
            session.cancelled = true;
            if (session.nativePort) {
                const np = session.nativePort;
                session.nativePort = null;
                np.disconnect();
            }
            if (session.picker) {
                const picker = session.picker;
                session.picker = null;
                if (picker.windowId !== null) {
                    browser.windows.remove(picker.windowId).catch(() => {});
                }
                picker.finish({ action: 'cancel' });
            }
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

function _runPasskeyGet(session, origin, options) {
    return sendCancellableNativeMessage({ type: 'passkeyQuery', origin, options }, session).then((queryRes) => {
        if (session.cancelled) {
            return;
        }

        if (
            !queryRes ||
            queryRes.fallback ||
            queryRes.error_name ||
            !Array.isArray(queryRes.credentials) ||
            queryRes.credentials.length === 0
        ) {
            session.finish(mapPasskeyResponse(queryRes));
            return;
        }

        const selectionPromise =
            queryRes.credentials.length === 1
                ? Promise.resolve({ action: 'select', credentialId: queryRes.credentials[0].id })
                : openPasskeyPicker(session, origin, queryRes.credentials);

        return selectionPromise.then((choice) => {
            if (session.cancelled) {
                return;
            }

            if (choice.action === 'fallback') {
                session.finish({ action: 'fallback' });
                return;
            }

            if (choice.action !== 'select' || !choice.credentialId) {
                session.finish({ action: 'reject', errorName: 'NotAllowedError' });
                return;
            }

            return sendCancellableNativeMessage(
                { type: 'passkeyGet', origin, credential_id: choice.credentialId, options },
                session
            ).then((getRes) => {
                if (!session.cancelled) {
                    session.finish(mapPasskeyResponse(getRes));
                }
            });
        });
    });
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

        activePasskeySession = session;
        const options = normalizePasskeyOptions(message.type, message.options);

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
    const notifyUnsupported = Boolean(options?.notifyUnsupported);

    if (!browser.scripting?.registerContentScripts) {
        if (notifyUnsupported) {
            showNotificationOnSetting(browser.i18n.getMessage('passkeyUnsupportedBrowserMessage'));
        }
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
                                if (notifyUnsupported) {
                                    showNotificationOnSetting(
                                        browser.i18n.getMessage('passkeyUnsupportedBrowserMessage')
                                    );
                                }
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
        return syncPasskeyContentScripts({ notifyUnsupported: Boolean(changes.usepasskeys.newValue) });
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
