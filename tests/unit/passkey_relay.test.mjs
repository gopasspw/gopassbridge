import { beforeEach, describe, expect, test, vi } from 'vitest';

function createFakePort() {
    const messageListeners = [];
    const disconnectListeners = [];
    return {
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
    };
}

describe('passkey_relay', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('gopassbridge/web-extension/passkey_relay.js');
    });

    test('prevents duplicate installation on the same document', () => {
        const doc = new EventTarget();
        const win = { CustomEvent, isSecureContext: true };
        expect(mod.installPasskeyRelay(win, doc)).toBe(true);
        expect(mod.installPasskeyRelay(win, doc)).toBe(false);
    });

    test('ignores malformed request and cancel events', () => {
        const doc = new EventTarget();
        const win = { CustomEvent, isSecureContext: true };
        mod.installPasskeyRelay(win, doc);

        doc.dispatchEvent(new CustomEvent(mod.REQUEST_EVENT, { detail: 42 }));
        doc.dispatchEvent(new CustomEvent(mod.REQUEST_EVENT, { detail: '{bad' }));
        doc.dispatchEvent(new CustomEvent(mod.REQUEST_EVENT, { detail: JSON.stringify(null) }));
        doc.dispatchEvent(
            new CustomEvent(mod.REQUEST_EVENT, {
                detail: JSON.stringify({ requestId: '1', method: 'bad', options: {} }),
            })
        );
        doc.dispatchEvent(
            new CustomEvent(mod.REQUEST_EVENT, {
                detail: JSON.stringify({ requestId: '1', method: 'get', options: null }),
            })
        );

        doc.dispatchEvent(new CustomEvent(mod.CANCEL_EVENT, { detail: 42 }));
        doc.dispatchEvent(new CustomEvent(mod.CANCEL_EVENT, { detail: '{bad' }));
        doc.dispatchEvent(new CustomEvent(mod.CANCEL_EVENT, { detail: JSON.stringify({ requestId: 123 }) }));
        doc.dispatchEvent(new CustomEvent(mod.CANCEL_EVENT, { detail: JSON.stringify({ requestId: 'unknown' }) }));

        expect(browser.runtime.connect).not.toHaveBeenCalled();
    });

    test('enforces secure context, focus, visibility, and permissions policy in isolated world', () => {
        const doc = new EventTarget();
        doc.hasFocus = vi.fn(() => true);
        doc.visibilityState = 'visible';
        const win = { CustomEvent, isSecureContext: false };
        mod.installPasskeyRelay(win, doc);

        const responses = [];
        doc.addEventListener(mod.RESPONSE_EVENT, (e) => responses.push(JSON.parse(e.detail)));

        const dispatch = (requestId, method = 'get') => {
            doc.dispatchEvent(
                new CustomEvent(mod.REQUEST_EVENT, {
                    detail: JSON.stringify({ requestId, method, options: { challenge: 'AAAA' } }),
                })
            );
        };

        // Insecure context
        dispatch('r1');
        win.isSecureContext = true;

        // Unfocused
        doc.hasFocus.mockReturnValueOnce(false);
        dispatch('r2');

        // Hidden tab
        doc.visibilityState = 'hidden';
        dispatch('r3');
        doc.visibilityState = 'visible';

        // Permissions policy blocked
        doc.permissionsPolicy = { allowsFeature: vi.fn(() => false) };
        dispatch('r4', 'create');
        doc.permissionsPolicy = undefined;
        doc.featurePolicy = { allowsFeature: vi.fn(() => false) };
        dispatch('r5', 'get');

        expect(browser.runtime.connect).not.toHaveBeenCalled();
        expect(responses).toEqual([
            { requestId: 'r1', action: 'fallback' },
            { requestId: 'r2', action: 'fallback' },
            { requestId: 'r3', action: 'fallback' },
            { requestId: 'r4', action: 'fallback' },
            { requestId: 'r5', action: 'fallback' },
        ]);
    });

    test('relays create/get requests, allow-lists response fields, handles cancel, disconnect, and connect failure', () => {
        const doc = new EventTarget();
        doc.permissionsPolicy = { allowsFeature: vi.fn(() => true) };
        const win = { CustomEvent, isSecureContext: true };
        mod.installPasskeyRelay(win, doc);

        const responses = [];
        doc.addEventListener(mod.RESPONSE_EVENT, (e) => responses.push(JSON.parse(e.detail)));

        // Connect throws -> fallback
        browser.runtime.connect.mockImplementationOnce(() => {
            throw new Error('context invalidated');
        });
        doc.dispatchEvent(
            new CustomEvent(mod.REQUEST_EVENT, {
                detail: JSON.stringify({ requestId: 'fail', method: 'get', options: {} }),
            })
        );
        expect(responses.pop()).toEqual({ requestId: 'fail', action: 'fallback' });

        // Resolve (strips extra fields like leaked errors/credentials)
        const port1 = createFakePort();
        browser.runtime.connect.mockReturnValueOnce(port1);
        const request = new CustomEvent(mod.REQUEST_EVENT, {
            cancelable: true,
            detail: JSON.stringify({ requestId: 'c1', method: 'create', options: { challenge: 'AA' } }),
        });
        expect(doc.dispatchEvent(request)).toBe(false);
        expect(port1.postMessage).toHaveBeenCalledWith({ type: 'PASSKEY_CREATE', options: { challenge: 'AA' } });
        port1.emitMessage({ action: 'resolve', credential: { id: 'abc' }, error: 'secret detail' });
        port1.emitDisconnect(); // Already responded, should not send a second response
        expect(port1.disconnect).toHaveBeenCalledTimes(1);
        expect(responses.pop()).toEqual({ requestId: 'c1', action: 'resolve', credential: { id: 'abc' } });

        // Reject with errorName
        const port2 = createFakePort();
        browser.runtime.connect.mockReturnValueOnce(port2);
        doc.dispatchEvent(
            new CustomEvent(mod.REQUEST_EVENT, {
                detail: JSON.stringify({ requestId: 'g1', method: 'get', options: { challenge: 'BB' } }),
            })
        );
        expect(port2.postMessage).toHaveBeenCalledWith({ type: 'PASSKEY_GET', options: { challenge: 'BB' } });
        port2.emitMessage({ action: 'reject', errorName: 'SecurityError', error: 'internal' });
        expect(responses.pop()).toEqual({ requestId: 'g1', action: 'reject', errorName: 'SecurityError' });

        // Missing action defaults to fallback (also test without permissionsPolicy defined)
        doc.permissionsPolicy = undefined;
        const port3 = createFakePort();
        browser.runtime.connect.mockReturnValueOnce(port3);
        doc.dispatchEvent(
            new CustomEvent(mod.REQUEST_EVENT, {
                detail: JSON.stringify({ requestId: 'g2', method: 'get', options: {} }),
            })
        );
        port3.emitMessage({});
        expect(responses.pop()).toEqual({ requestId: 'g2', action: 'fallback' });

        // Unexpected disconnect before response -> fallback
        const port4 = createFakePort();
        browser.runtime.connect.mockReturnValueOnce(port4);
        doc.dispatchEvent(
            new CustomEvent(mod.REQUEST_EVENT, {
                detail: JSON.stringify({ requestId: 'g3', method: 'get', options: {} }),
            })
        );
        port4.emitDisconnect();
        expect(responses.pop()).toEqual({ requestId: 'g3', action: 'fallback' });

        // Explicit cancel disconnects port
        const port5 = createFakePort();
        browser.runtime.connect.mockReturnValueOnce(port5);
        doc.dispatchEvent(
            new CustomEvent(mod.REQUEST_EVENT, {
                detail: JSON.stringify({ requestId: 'g4', method: 'get', options: {} }),
            })
        );
        doc.dispatchEvent(
            new CustomEvent(mod.CANCEL_EVENT, {
                detail: JSON.stringify({ requestId: 'g4' }),
            })
        );
        expect(port5.disconnect).toHaveBeenCalledTimes(1);
    });
});
