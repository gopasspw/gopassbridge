import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

function createFakePort(overrides = {}) {
    const messageListeners = [];
    const disconnectListeners = [];
    return {
        name: 'passkey',
        sender: { tab: { id: 1 }, frameId: 0, origin: 'https://login.example.com', url: 'https://login.example.com/a' },
        postMessage: vi.fn(),
        disconnect: vi.fn(),
        onMessage: { addListener: vi.fn((fn) => messageListeners.push(fn)) },
        onDisconnect: { addListener: vi.fn((fn) => disconnectListeners.push(fn)) },
        emitMessage(msg) {
            messageListeners.forEach((fn) => {
                fn(msg);
            });
        },
        emitDisconnect() {
            disconnectListeners.forEach((fn) => {
                fn();
            });
        },
        ...overrides,
    };
}

async function flushPromises() {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve();
    }
}

describe('passkey_background', () => {
    let pb;
    let getSettingsMock;
    let sendNativeAppMessageMock;
    let connectNativeAppMock;
    let showNotificationOnSettingMock;

    beforeEach(async () => {
        getSettingsMock = vi.fn().mockResolvedValue({ usepasskeys: true });
        sendNativeAppMessageMock = vi.fn().mockResolvedValue({ major: 1, minor: 17, patch: 6 });
        connectNativeAppMock = vi.fn();
        showNotificationOnSettingMock = vi.fn();

        vi.stubGlobal('getSettings', getSettingsMock);
        vi.stubGlobal('sendNativeAppMessage', sendNativeAppMessageMock);
        vi.stubGlobal('connectNativeApp', connectNativeAppMock);
        vi.stubGlobal('showNotificationOnSetting', showNotificationOnSettingMock);
        browser.windows.create.mockResolvedValue({ id: 42 });
        browser.windows.remove.mockResolvedValue(undefined);
        vi.stubGlobal('isVersionAtLeast', (resp, req) => {
            if (!resp) return false;
            const [maj, min, pat] = req;
            return (
                resp.major > maj ||
                (resp.major === maj && (resp.minor > min || (resp.minor === min && resp.patch >= pat)))
            );
        });

        pb = await import('gopassbridge/web-extension/passkey_background.js');
    });

    afterEach(() => {
        pb._resetState();
    });

    describe('extractTrustedOrigin', () => {
        test('accepts top-level https, http://localhost, and http://*.localhost origins', () => {
            expect(
                pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0, origin: 'https://login.example.com:8443' })
            ).toBe('https://login.example.com:8443');
            expect(pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0, url: 'http://localhost:3000/login' })).toBe(
                'http://localhost:3000'
            );
            expect(
                pb.extractTrustedOrigin({
                    tab: { id: 1 },
                    frameId: 0,
                    url: 'http://app.localhost/login',
                })
            ).toBe('http://app.localhost');
        });

        test('rejects non-top-frame, missing tab, opaque, invalid, and insecure origins', () => {
            expect(pb.extractTrustedOrigin(null)).toBeNull();
            expect(pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 1, origin: 'https://example.com' })).toBeNull();
            expect(pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0 })).toBeNull();
            for (const origin of ['null', null, '']) {
                expect(
                    pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0, origin, url: 'https://example.com/' })
                ).toBeNull();
            }
            expect(pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0, url: 'not-a-url' })).toBeNull();
            expect(pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0, origin: 'http://example.com' })).toBeNull();
            expect(pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0, origin: 'http://127.0.0.1' })).toBeNull();
            expect(pb.extractTrustedOrigin({ tab: { id: 1 }, frameId: 0, origin: 'chrome://settings' })).toBeNull();
        });
    });

    describe('normalizePasskeyOptions', () => {
        test('normalizes timeout and pubKeyCredParams[].alg and removes null/undefined timeout', () => {
            expect(
                pb.normalizePasskeyOptions('PASSKEY_CREATE', {
                    timeout: 60000.8,
                    pubKeyCredParams: [{ type: 'public-key', alg: -7.5 }],
                })
            ).toEqual({
                timeout: 60000,
                pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            });

            expect(pb.normalizePasskeyOptions('PASSKEY_GET', { timeout: undefined, challenge: 'AA' })).toEqual({
                challenge: 'AA',
            });
            expect(pb.normalizePasskeyOptions('PASSKEY_GET', { timeout: null, challenge: 'AA' })).toEqual({
                challenge: 'AA',
            });
            expect(pb.normalizePasskeyOptions('PASSKEY_GET', { challenge: 'AA' })).toEqual({ challenge: 'AA' });
        });
    });

    describe('checkPasskeyNativeVersion', () => {
        test('caches true when >= 1.17.6 and returns false on older version or error', async () => {
            sendNativeAppMessageMock.mockResolvedValueOnce({ major: 1, minor: 17, patch: 5 });
            await expect(pb.checkPasskeyNativeVersion()).resolves.toBe(false);

            sendNativeAppMessageMock.mockRejectedValueOnce(new Error('missing host'));
            await expect(pb.checkPasskeyNativeVersion()).resolves.toBe(false);

            sendNativeAppMessageMock.mockResolvedValueOnce({ major: 1, minor: 17, patch: 6 });
            await expect(pb.checkPasskeyNativeVersion()).resolves.toBe(true);
            await expect(pb.checkPasskeyNativeVersion()).resolves.toBe(true);
            expect(sendNativeAppMessageMock).toHaveBeenCalledTimes(3);
        });
    });

    describe('mapPasskeyResponse', () => {
        test('maps credential, warning, fallback, valid error_name, and unknown responses', () => {
            expect(pb.mapPasskeyResponse({ credential: { id: 'x' }, warning: 'not synced' })).toEqual({
                action: 'resolve',
                credential: { id: 'x' },
            });
            expect(showNotificationOnSettingMock).toHaveBeenCalledWith('not synced');

            expect(pb.mapPasskeyResponse({ fallback: true, error_name: 'NotAllowedError' })).toEqual({
                action: 'fallback',
            });
            expect(pb.mapPasskeyResponse({ error_name: 'InvalidStateError', error: 'secret' })).toEqual({
                action: 'reject',
                errorName: 'InvalidStateError',
            });
            expect(pb.mapPasskeyResponse({ error_name: 'BogusError' })).toEqual({ action: 'fallback' });
            expect(pb.mapPasskeyResponse({ error: 'unknown message of type passkeyGet' })).toEqual({
                action: 'fallback',
            });
            expect(pb.mapPasskeyResponse(null)).toEqual({ action: 'fallback' });
        });
    });

    describe('content script registration and init', () => {
        test('registers, skips already-registered, force-reregisters, and unregisters dynamic content scripts', async () => {
            getSettingsMock.mockResolvedValueOnce({ usepasskeys: true });
            browser.scripting.unregisterContentScripts.mockRejectedValueOnce(new Error('not registered yet'));
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(true);
            expect(browser.scripting.unregisterContentScripts).toHaveBeenCalledWith({ ids: pb.PASSKEY_SCRIPT_IDS });
            expect(browser.scripting.registerContentScripts).toHaveBeenCalledWith(pb.PASSKEY_SCRIPTS);

            // Already registered -> skips unregister/register on routine sync
            browser.scripting.unregisterContentScripts.mockClear();
            browser.scripting.registerContentScripts.mockClear();
            browser.scripting.getRegisteredContentScripts.mockResolvedValueOnce(
                pb.PASSKEY_SCRIPT_IDS.map((id) => ({ id }))
            );
            getSettingsMock.mockResolvedValueOnce({ usepasskeys: true });
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(true);
            expect(browser.scripting.unregisterContentScripts).not.toHaveBeenCalled();
            expect(browser.scripting.registerContentScripts).not.toHaveBeenCalled();

            // force: true re-registers even when already present
            getSettingsMock.mockResolvedValueOnce({ usepasskeys: true });
            await expect(pb.syncPasskeyContentScripts({ force: true })).resolves.toBe(true);
            expect(browser.scripting.registerContentScripts).toHaveBeenCalledWith(pb.PASSKEY_SCRIPTS);

            // getRegisteredContentScripts error or missing falls back to re-registering
            browser.scripting.registerContentScripts.mockClear();
            browser.scripting.getRegisteredContentScripts.mockRejectedValueOnce(new Error('query failed'));
            getSettingsMock.mockResolvedValueOnce({ usepasskeys: true });
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(true);
            expect(browser.scripting.registerContentScripts).toHaveBeenCalledTimes(1);

            browser.scripting.registerContentScripts.mockClear();
            delete browser.scripting.getRegisteredContentScripts;
            getSettingsMock.mockResolvedValueOnce({ usepasskeys: true });
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(true);
            expect(browser.scripting.registerContentScripts).toHaveBeenCalledTimes(1);

            // Disabled -> unregisters and does not register
            browser.scripting.registerContentScripts.mockClear();
            getSettingsMock.mockResolvedValueOnce({ usepasskeys: false });
            browser.scripting.unregisterContentScripts.mockRejectedValueOnce(new Error('not registered'));
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(false);
            expect(browser.scripting.registerContentScripts).not.toHaveBeenCalled();
        });

        test('serializes concurrent sync calls to avoid duplicate script ID races on startup', async () => {
            const registered = new Set();
            let resolveFirstUnregister;
            browser.scripting.getRegisteredContentScripts.mockImplementation(() =>
                Promise.resolve(Array.from(registered, (id) => ({ id })))
            );
            browser.scripting.unregisterContentScripts.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveFirstUnregister = () => {
                            registered.clear();
                            resolve();
                        };
                    })
            );
            browser.scripting.unregisterContentScripts.mockImplementation(() => {
                registered.clear();
                return Promise.resolve();
            });
            browser.scripting.registerContentScripts.mockImplementation((scripts) => {
                for (const s of scripts) {
                    if (registered.has(s.id)) {
                        return Promise.reject(new Error(`Duplicate script ID '${s.id}'`));
                    }
                    registered.add(s.id);
                }
                return Promise.resolve();
            });

            const first = pb.syncPasskeyContentScripts({ force: true });
            const second = pb.syncPasskeyContentScripts({ force: true });
            await flushPromises();
            resolveFirstUnregister();
            await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
            expect(showNotificationOnSettingMock).not.toHaveBeenCalled();
        });

        test('handles unsupported scripting API, registration failure, and storage failure gracefully', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

            browser.scripting.registerContentScripts.mockRejectedValueOnce(new Error('world MAIN not supported'));
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(false);
            expect(warnSpy).toHaveBeenCalled();
            expect(showNotificationOnSettingMock).not.toHaveBeenCalled();

            getSettingsMock.mockRejectedValueOnce(new Error('storage broken'));
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(false);

            delete browser.scripting;
            await expect(pb.syncPasskeyContentScripts()).resolves.toBe(false);
            expect(showNotificationOnSettingMock).not.toHaveBeenCalled();
        });

        test('re-syncs on sync storage change for usepasskeys only', async () => {
            await expect(pb.handlePasskeyStorageChange({ markfields: { newValue: false } }, 'sync')).resolves.toBe(
                false
            );
            await expect(pb.handlePasskeyStorageChange({ usepasskeys: { newValue: true } }, 'local')).resolves.toBe(
                false
            );
            await expect(pb.handlePasskeyStorageChange({ usepasskeys: { newValue: true } }, 'sync')).resolves.toBe(
                true
            );
        });

        test('initPasskeyBackground wires lifecycle listeners with and without onInstalled/onStartup', async () => {
            await pb.initPasskeyBackground();
            expect(browser.runtime.onConnect.addListener).toHaveBeenCalledWith(pb.handlePasskeyConnect);
            expect(browser.storage.onChanged.addListener).toHaveBeenCalledWith(pb.handlePasskeyStorageChange);
            expect(browser.runtime.onInstalled.addListener).toHaveBeenCalledTimes(1);
            expect(browser.runtime.onStartup.addListener).toHaveBeenCalledTimes(1);

            const onInstalled = browser.runtime.onInstalled.addListener.mock.calls[0][0];
            const onStartup = browser.runtime.onStartup.addListener.mock.calls[0][0];
            await expect(onInstalled()).resolves.toBe(true);
            await expect(onStartup()).resolves.toBe(true);

            delete browser.runtime.onInstalled;
            delete browser.runtime.onStartup;
            await pb.initPasskeyBackground();
        });
    });

    describe('handlePasskeyConnect', () => {
        function sendPickerMessage(type, payload = {}) {
            const { url } = browser.windows.create.mock.lastCall[0];
            const requestId = new URL(url).searchParams.get('requestId');
            return pb.handlePasskeyPickerMessage({ type, requestId, ...payload }, { url });
        }

        test('malformed creation parameters cannot block the next request', async () => {
            const invalid = createFakePort();
            pb.handlePasskeyConnect(invalid);
            invalid.emitMessage({ type: 'PASSKEY_CREATE', options: { pubKeyCredParams: [null] } });
            expect(invalid.postMessage).toHaveBeenCalledWith({ action: 'reject', errorName: 'TypeError' });
            expect(invalid.disconnect).toHaveBeenCalledOnce();
            expect(getSettingsMock).not.toHaveBeenCalled();

            const valid = createFakePort();
            const native = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(native);
            pb.handlePasskeyConnect(valid);
            valid.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            expect(native.postMessage).toHaveBeenCalledOnce();
            valid.emitDisconnect();
        });

        test('ignores unrelated ports and rejects malformed, untrusted, disabled, old-version, and concurrent requests', async () => {
            const otherPort = createFakePort({ name: 'other' });
            pb.handlePasskeyConnect(otherPort);
            expect(otherPort.onMessage.addListener).not.toHaveBeenCalled();

            // Untrusted origin / invalid message / duplicate message on same port
            const badPort = createFakePort({ sender: { tab: { id: 1 }, frameId: 1, origin: 'https://example.com' } });
            pb.handlePasskeyConnect(badPort);
            badPort.emitMessage({ type: 'PASSKEY_CREATE', options: {} });
            badPort.emitMessage({ type: 'PASSKEY_CREATE', options: {} });
            badPort.emitDisconnect();
            expect(badPort.postMessage).toHaveBeenCalledTimes(1);
            expect(badPort.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // Disabled setting
            getSettingsMock.mockResolvedValueOnce({ usepasskeys: false });
            const disabledPort = createFakePort();
            pb.handlePasskeyConnect(disabledPort);
            disabledPort.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            expect(disabledPort.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // Settings lookup error
            getSettingsMock.mockRejectedValueOnce(new Error('storage err'));
            const errPort = createFakePort();
            pb.handlePasskeyConnect(errPort);
            errPort.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            expect(errPort.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // Old gopass-jsonapi version
            sendNativeAppMessageMock.mockResolvedValueOnce({ major: 1, minor: 17, patch: 5 });
            const oldPort = createFakePort();
            pb.handlePasskeyConnect(oldPort);
            oldPort.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            expect(oldPort.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // Concurrent session fallback
            const nativePort = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(nativePort);
            const firstPort = createFakePort();
            pb.handlePasskeyConnect(firstPort);
            firstPort.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();

            const secondPort = createFakePort();
            pb.handlePasskeyConnect(secondPort);
            secondPort.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            expect(secondPort.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // Cancel first port disconnects native port (and duplicate disconnect is safe)
            firstPort.emitDisconnect();
            firstPort.emitDisconnect();
            expect(nativePort.disconnect).toHaveBeenCalledTimes(1);
        });

        test('completes passkeyCreate end-to-end and handles native connect/post/disconnect errors', async () => {
            const nativePort = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(nativePort);

            const pagePort = createFakePort();
            pb.handlePasskeyConnect(pagePort);
            pagePort.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA', timeout: 60000 } });
            await flushPromises();

            expect(nativePort.postMessage).toHaveBeenCalledWith({
                type: 'passkeyCreate',
                origin: 'https://login.example.com',
                options: { challenge: 'AA', timeout: 60000 },
            });

            nativePort.emitMessage({ entry: 'passkeys/example.com/alice', credential: { id: 'cred-1' } });
            nativePort.emitDisconnect(); // Already settled
            await flushPromises();
            expect(pagePort.postMessage).toHaveBeenCalledWith({ action: 'resolve', credential: { id: 'cred-1' } });

            // connectNative throws -> fallback
            connectNativeAppMock.mockImplementationOnce(() => {
                throw new Error('no native host');
            });
            const p2 = createFakePort();
            pb.handlePasskeyConnect(p2);
            p2.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            expect(p2.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // postMessage throws -> fallback
            const badNative = createFakePort({
                postMessage: vi.fn(() => {
                    throw new Error('broken pipe');
                }),
            });
            connectNativeAppMock.mockReturnValueOnce(badNative);
            const p3 = createFakePort();
            pb.handlePasskeyConnect(p3);
            p3.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            expect(p3.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // Native port disconnects before responding -> fallback (and postMessage failure on page port is swallowed)
            const deadNative = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(deadNative);
            const p4 = createFakePort({
                postMessage: vi.fn(() => {
                    throw new Error('port closed');
                }),
            });
            pb.handlePasskeyConnect(p4);
            p4.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            deadNative.emitDisconnect();
            await flushPromises();
            expect(p4.disconnect).toHaveBeenCalled();
        });

        test('waits for explicit selection even for a single match and accepts delayed selection', async () => {
            const queryNative = createFakePort();
            const getNative = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(queryNative).mockReturnValueOnce(getNative);

            const pagePort = createFakePort();
            pb.handlePasskeyConnect(pagePort);
            pagePort.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();

            expect(queryNative.postMessage).toHaveBeenCalledWith({
                type: 'passkeyQuery',
                origin: 'https://login.example.com',
                options: { challenge: 'BB' },
            });

            queryNative.emitMessage({
                credentials: [{ id: 'cred-1', entry: 'passkeys/example.com/alice', user_name: 'alice' }],
            });
            await flushPromises();

            expect(browser.windows.create).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(40000);
            expect(pagePort.postMessage).not.toHaveBeenCalled();
            expect(getNative.postMessage).not.toHaveBeenCalled();
            await expect(sendPickerMessage('PASSKEY_PICKER_PING')).resolves.toEqual({ ok: true });
            await sendPickerMessage('PASSKEY_PICKER_RESULT', { action: 'select', credentialId: 'cred-1' });
            await flushPromises();
            expect(getNative.postMessage).toHaveBeenCalledWith({
                type: 'passkeyGet',
                origin: 'https://login.example.com',
                credential_id: 'cred-1',
                options: { challenge: 'BB' },
            });

            getNative.emitMessage({ entry: 'passkeys/example.com/alice', credential: { id: 'cred-1' } });
            await flushPromises();
            expect(pagePort.postMessage).toHaveBeenCalledWith({ action: 'resolve', credential: { id: 'cred-1' } });
        });

        test('keeps missing and unavailable accounts private until the user chooses the browser', async () => {
            for (const queryResp of [
                { fallback: true, error_name: 'NotAllowedError' },
                { credentials: [] },
                { error: 'store unavailable' },
            ]) {
                const queryNative = createFakePort();
                connectNativeAppMock.mockReturnValueOnce(queryNative);
                const pagePort = createFakePort();
                pb.handlePasskeyConnect(pagePort);
                pagePort.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
                await flushPromises();
                const data = sendPickerMessage('PASSKEY_PICKER_GET');
                queryNative.emitMessage(queryResp);
                await flushPromises();
                await expect(data).resolves.toEqual({ origin: 'https://login.example.com', candidates: [] });
                expect(pagePort.postMessage).not.toHaveBeenCalled();
                await sendPickerMessage('PASSKEY_PICKER_RESULT', { action: 'fallback' });
                await flushPromises();
                expect(pagePort.postMessage).toHaveBeenCalledWith({ action: 'fallback' });
            }
        });

        test('returns only the name of native validation errors and closes the picker', async () => {
            for (const errorName of ['SecurityError', 'TypeError']) {
                const query = createFakePort();
                connectNativeAppMock.mockReturnValueOnce(query);
                const page = createFakePort();
                pb.handlePasskeyConnect(page);
                page.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
                await flushPromises();
                const data = sendPickerMessage('PASSKEY_PICKER_GET');
                query.emitMessage({ error_name: errorName, error: 'internal details' });
                await expect(data).resolves.toBeNull();
                expect(page.postMessage).toHaveBeenCalledWith({ action: 'reject', errorName });
                expect(browser.windows.remove).toHaveBeenCalledWith(42);
            }
        });

        test('dismisses the picker and cancels discovery at the deadline', async () => {
            for (const [timeout, wait] of [
                [60000, 60000],
                [600000, 300000],
            ]) {
                const query = createFakePort();
                connectNativeAppMock.mockReturnValueOnce(query);
                const page = createFakePort();
                pb.handlePasskeyConnect(page);
                page.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB', timeout } });
                await flushPromises();
                await vi.advanceTimersByTimeAsync(wait - 1);
                expect(page.postMessage).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1);
                expect(query.disconnect).toHaveBeenCalledOnce();
                expect(browser.windows.remove).toHaveBeenCalledWith(42);
                expect(page.postMessage).toHaveBeenCalledWith({ action: 'reject', errorName: 'NotAllowedError' });
                await expect(sendPickerMessage('PASSKEY_PICKER_PING')).resolves.toBeNull();
            }
        });

        test('opens account picker for multiple candidates, validates sender, and handles select/fallback/cancel/close/create-error/disconnect', async () => {
            const candidates = [
                { id: 'c1', entry: 'passkeys/example.com/alice', user_name: 'alice', user_display_name: 'Alice' },
                { id: 'c2', entry: 'passkeys/example.com/bob', user_name: 'bob', user_display_name: 'Bob' },
            ];

            // 1. Select candidate from picker
            const q1 = createFakePort();
            const g1 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q1).mockReturnValueOnce(g1);
            browser.windows.create.mockResolvedValueOnce({ id: 77 });

            const p1 = createFakePort();
            pb.handlePasskeyConnect(p1);
            p1.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            q1.emitMessage({ credentials: candidates });
            await flushPromises();

            const pickerUrl = browser.windows.create.mock.calls[0][0].url;
            const requestId = new URL(pickerUrl).searchParams.get('requestId');

            // Reject spoofed sender URL or wrong requestId
            await expect(
                pb.handlePasskeyPickerMessage(
                    { type: 'PASSKEY_PICKER_GET', requestId },
                    { url: 'https://evil.example/' }
                )
            ).resolves.toBeNull();
            await expect(
                pb.handlePasskeyPickerMessage({ type: 'PASSKEY_PICKER_GET', requestId: 'wrong' }, { url: pickerUrl })
            ).resolves.toBeNull();

            // Valid picker fetches candidates
            await expect(
                pb.handlePasskeyPickerMessage({ type: 'PASSKEY_PICKER_GET', requestId }, { url: pickerUrl })
            ).resolves.toEqual({ origin: 'https://login.example.com', candidates });

            // Unrelated window close ignored
            const onRemoved = browser.windows.onRemoved.addListener.mock.calls[0][0];
            onRemoved(999);

            // Picker submits selection
            await expect(
                pb.handlePasskeyPickerMessage(
                    { type: 'PASSKEY_PICKER_RESULT', requestId, action: 'select', credentialId: 'c2' },
                    { url: pickerUrl }
                )
            ).resolves.toEqual({ ok: true });
            await flushPromises();

            expect(g1.postMessage).toHaveBeenCalledWith({
                type: 'passkeyGet',
                origin: 'https://login.example.com',
                credential_id: 'c2',
                options: { challenge: 'BB' },
            });
            g1.emitMessage({ entry: 'passkeys/example.com/bob', credential: { id: 'c2' } });
            await flushPromises();
            expect(p1.postMessage).toHaveBeenCalledWith({ action: 'resolve', credential: { id: 'c2' } });

            // 2. Picker fallback
            const q2 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q2);
            browser.windows.create.mockResolvedValueOnce({ id: 78 });
            const p2 = createFakePort();
            pb.handlePasskeyConnect(p2);
            p2.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            q2.emitMessage({ credentials: candidates });
            await flushPromises();
            const pickerUrl2 = browser.windows.create.mock.calls[1][0].url;
            const reqId2 = new URL(pickerUrl2).searchParams.get('requestId');
            await pb.handlePasskeyPickerMessage(
                { type: 'PASSKEY_PICKER_RESULT', requestId: reqId2, action: 'fallback' },
                { url: pickerUrl2 }
            );
            await flushPromises();
            expect(p2.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // 3. User closes picker window -> NotAllowedError
            const q3 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q3);
            browser.windows.create.mockResolvedValueOnce({ id: 79 });
            const p3 = createFakePort();
            pb.handlePasskeyConnect(p3);
            p3.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            q3.emitMessage({ credentials: candidates });
            await flushPromises();
            const onRemoved3 = browser.windows.onRemoved.addListener.mock.calls[2][0];
            onRemoved3(79);
            await flushPromises();
            expect(p3.postMessage).toHaveBeenCalledWith({ action: 'reject', errorName: 'NotAllowedError' });

            // 4. browser.windows.create fails -> fallback
            const q4 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q4);
            browser.windows.create.mockRejectedValueOnce(new Error('no windows'));
            const p4 = createFakePort();
            pb.handlePasskeyConnect(p4);
            p4.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            q4.emitMessage({ credentials: candidates });
            await flushPromises();
            expect(p4.postMessage).toHaveBeenCalledWith({ action: 'fallback' });

            // 5. Page disconnects while picker window is open -> closes picker window
            const q5 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q5);
            browser.windows.create.mockResolvedValueOnce({ id: 80 });
            browser.windows.remove.mockRejectedValueOnce(new Error('already closed'));
            const p5 = createFakePort();
            pb.handlePasskeyConnect(p5);
            p5.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            q5.emitMessage({ credentials: candidates });
            await flushPromises();
            p5.emitDisconnect();
            await flushPromises();
            expect(browser.windows.remove).toHaveBeenCalledWith(80);
        });

        test('handles cancellation during async stages cleanly', async () => {
            // Cancel while getSettings is pending
            let resolveSettings;
            getSettingsMock.mockReturnValueOnce(
                new Promise((r) => {
                    resolveSettings = r;
                })
            );
            const p1 = createFakePort();
            pb.handlePasskeyConnect(p1);
            p1.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            p1.emitDisconnect();
            resolveSettings({ usepasskeys: true });
            await flushPromises();
            expect(connectNativeAppMock).not.toHaveBeenCalled();

            // Cancel while checkPasskeyNativeVersion is pending
            pb._resetState();
            let resolveVersion;
            sendNativeAppMessageMock.mockReturnValueOnce(
                new Promise((r) => {
                    resolveVersion = r;
                })
            );
            const p2 = createFakePort();
            pb.handlePasskeyConnect(p2);
            p2.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
            await flushPromises();
            p2.emitDisconnect();
            resolveVersion({ major: 1, minor: 17, patch: 6 });
            await flushPromises();
            expect(connectNativeAppMock).not.toHaveBeenCalled();

            // Cancel while windows.create is pending for picker -> closes created window immediately
            const q3 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q3);
            let resolveWindow;
            browser.windows.create.mockReturnValueOnce(
                new Promise((r) => {
                    resolveWindow = r;
                })
            );
            browser.windows.remove.mockRejectedValueOnce(new Error('already closed'));
            const p3 = createFakePort();
            pb.handlePasskeyConnect(p3);
            p3.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            q3.emitMessage({
                credentials: [
                    { id: 'c1', entry: 'passkeys/example.com/a', user_name: 'a' },
                    { id: 'c2', entry: 'passkeys/example.com/b', user_name: 'b' },
                ],
            });
            await flushPromises();
            p3.emitDisconnect();
            resolveWindow({ id: 91 });
            await flushPromises();
            expect(browser.windows.remove).toHaveBeenCalledWith(91);

            // Cancel during passkeyGet native call -> suppresses response
            const q4 = createFakePort();
            const g4 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q4).mockReturnValueOnce(g4);
            const p4 = createFakePort();
            pb.handlePasskeyConnect(p4);
            p4.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            q4.emitMessage({ credentials: [{ id: 'c1', entry: 'passkeys/example.com/a', user_name: 'a' }] });
            await flushPromises();
            await sendPickerMessage('PASSKEY_PICKER_RESULT', { action: 'select', credentialId: 'c1' });
            await flushPromises();
            expect(g4.postMessage).toHaveBeenCalledOnce();
            p4.emitDisconnect();
            g4.emitDisconnect();
            g4.emitMessage({ credential: { id: 'c1' } });
            await flushPromises();
            expect(p4.postMessage).not.toHaveBeenCalled();

            // Cancel during passkeyQuery native call -> dismisses picker and suppresses get
            const q5 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(q5);
            const p5 = createFakePort();
            pb.handlePasskeyConnect(p5);
            p5.emitMessage({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
            await flushPromises();
            p5.emitDisconnect();
            q5.emitDisconnect();
            await flushPromises();
            expect(p5.postMessage).not.toHaveBeenCalled();

            // Cancel during passkeyCreate native call -> suppresses response
            const c6 = createFakePort();
            connectNativeAppMock.mockReturnValueOnce(c6);
            const p6 = createFakePort();
            pb.handlePasskeyConnect(p6);
            p6.emitMessage({ type: 'PASSKEY_CREATE', options: { challenge: 'CC' } });
            await flushPromises();
            p6.emitDisconnect();
            c6.emitDisconnect();
            await flushPromises();
            expect(p6.postMessage).not.toHaveBeenCalled();
        });
    });
});
