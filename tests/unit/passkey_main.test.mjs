import { beforeEach, describe, expect, test, vi } from 'vitest';

function createMockEnv(overrides = {}) {
    const doc = new EventTarget();
    doc.hasFocus = vi.fn(() => true);
    doc.visibilityState = 'visible';

    const origCreate = vi.fn().mockResolvedValue({ native: 'create' });
    const origGet = vi.fn().mockResolvedValue({ native: 'get' });

    function FakePublicKeyCredential() {}
    function FakeAttestationResponse() {}
    function FakeAssertionResponse() {}

    const win = {
        navigator: {
            credentials: {
                create: origCreate,
                get: origGet,
            },
        },
        isSecureContext: true,
        Promise,
        DOMException,
        TypeError,
        ArrayBuffer,
        Uint8Array,
        CustomEvent,
        AbortSignal,
        JSON,
        btoa: globalThis.btoa.bind(globalThis),
        atob: globalThis.atob.bind(globalThis),
        crypto: globalThis.crypto,
        Object,
        Array,
        PublicKeyCredential: FakePublicKeyCredential,
        AuthenticatorAttestationResponse: FakeAttestationResponse,
        AuthenticatorAssertionResponse: FakeAssertionResponse,
        ...overrides.win,
    };

    Object.assign(doc, overrides.doc);

    return { win, doc, origCreate, origGet };
}

function makeCreationOptions(extra = {}) {
    return {
        publicKey: {
            rp: { id: 'example.com', name: 'Example Inc.' },
            user: {
                id: new Uint8Array([1, 2, 3, 4]),
                name: 'alice',
                displayName: 'Alice',
            },
            challenge: new Uint8Array([10, 20, 30, 40]).buffer,
            pubKeyCredParams: [
                { type: 'public-key', alg: -7.9 },
                { type: 'public-key', alg: '-257' },
            ],
            timeout: 60000.9,
            excludeCredentials: [
                {
                    type: 'public-key',
                    id: new Uint8Array([5, 6, 7, 8]).subarray(1, 3),
                    transports: ['internal'],
                },
            ],
            authenticatorSelection: {
                authenticatorAttachment: 'platform',
                residentKey: 'required',
                requireResidentKey: true,
                userVerification: 'preferred',
            },
            hints: ['client-device'],
            attestation: 'none',
            attestationFormats: ['none'],
            extensions: { credProps: true },
            ...extra,
        },
    };
}

function makeRequestOptions(extra = {}) {
    return {
        publicKey: {
            challenge: new Uint8Array([9, 8, 7, 6]),
            timeout: 120000.4,
            rpId: 'example.com',
            allowCredentials: [{ type: 'public-key', id: new Uint8Array([1, 2, 3]).buffer }],
            userVerification: 'preferred',
            hints: ['client-device'],
            ...extra,
        },
    };
}

describe('passkey_main', () => {
    let mod;

    beforeEach(async () => {
        mod = await import('gopassbridge/web-extension/passkey_main.js');
    });

    test('returns false when navigator.credentials is missing or already installed', () => {
        expect(mod.installPasskeyInterceptor(null, document)).toBe(false);
        expect(mod.installPasskeyInterceptor({ navigator: {} }, document)).toBe(false);

        const { win, doc } = createMockEnv();
        expect(mod.installPasskeyInterceptor(win, doc)).toBe(true);
        expect(mod.installPasskeyInterceptor(win, doc)).toBe(false);
    });

    test('passes through non-publicKey, conditional, silent, invalid signal, unfocused, hidden, insecure, and disallowed calls', async () => {
        const { win, doc, origCreate, origGet } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);

        await expect(win.navigator.credentials.create(null)).resolves.toEqual({ native: 'create' });
        await expect(win.navigator.credentials.create({ password: {} })).resolves.toEqual({ native: 'create' });
        await expect(win.navigator.credentials.get({ publicKey: 'bad' })).resolves.toEqual({ native: 'get' });
        await expect(
            win.navigator.credentials.get({ mediation: 'conditional', publicKey: { challenge: new Uint8Array([1]) } })
        ).resolves.toEqual({ native: 'get' });
        await expect(
            win.navigator.credentials.get({ mediation: 'silent', publicKey: { challenge: new Uint8Array([1]) } })
        ).resolves.toEqual({ native: 'get' });
        await expect(win.navigator.credentials.get({ ...makeRequestOptions(), uiMode: 'immediate' })).resolves.toEqual({
            native: 'get',
        });
        await expect(
            win.navigator.credentials.get({ signal: { aborted: false }, publicKey: { challenge: new Uint8Array([1]) } })
        ).resolves.toEqual({ native: 'get' });

        win.isSecureContext = false;
        await expect(win.navigator.credentials.get(makeRequestOptions())).resolves.toEqual({ native: 'get' });
        win.isSecureContext = true;

        doc.hasFocus.mockReturnValueOnce(false);
        await expect(win.navigator.credentials.get(makeRequestOptions())).resolves.toEqual({ native: 'get' });

        doc.visibilityState = 'hidden';
        await expect(win.navigator.credentials.get(makeRequestOptions())).resolves.toEqual({ native: 'get' });
        doc.visibilityState = 'visible';

        doc.permissionsPolicy = { allowsFeature: vi.fn(() => false) };
        await expect(win.navigator.credentials.create(makeCreationOptions())).resolves.toEqual({ native: 'create' });
        expect(doc.permissionsPolicy.allowsFeature).toHaveBeenCalledWith('publickey-credentials-create');

        doc.permissionsPolicy = undefined;
        doc.featurePolicy = { allowsFeature: vi.fn(() => false) };
        await expect(win.navigator.credentials.get(makeRequestOptions())).resolves.toEqual({ native: 'get' });
        expect(doc.featurePolicy.allowsFeature).toHaveBeenCalledWith('publickey-credentials-get');

        expect(origCreate).toHaveBeenCalledTimes(3);
        expect(origGet).toHaveBeenCalledTimes(9);
    });

    test('delegates missing and null pubKeyCredParams but accepts an explicit empty list', async () => {
        const { win, doc, origCreate } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);
        const request = vi.fn();
        doc.addEventListener(mod.REQUEST_EVENT, request);
        const missing = makeCreationOptions();
        delete missing.publicKey.pubKeyCredParams;
        await win.navigator.credentials.create(missing);
        await win.navigator.credentials.create(makeCreationOptions({ pubKeyCredParams: null }));
        expect(origCreate).toHaveBeenCalledTimes(2);
        expect(request).not.toHaveBeenCalled();
        await win.navigator.credentials.create(makeCreationOptions({ pubKeyCredParams: [] }));
        expect(request).toHaveBeenCalledOnce();
    });

    test('accepts inactive extension defaults added by Chromium JSON parsers', async () => {
        const { win, doc } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);
        const requests = [];
        doc.addEventListener(mod.REQUEST_EVENT, (event) => requests.push(JSON.parse(event.detail)));
        const extensions = { credProps: false, enforceCredentialProtectionPolicy: false };
        await win.navigator.credentials.create(makeCreationOptions({ extensions: { ...extensions, credProps: true } }));
        await win.navigator.credentials.get(makeRequestOptions({ extensions }));
        expect(requests).toHaveLength(2);
        expect(requests[0].options.extensions).toEqual({ credProps: true });
        expect(requests[1].options.extensions).toBeUndefined();

        await win.navigator.credentials.create(
            makeCreationOptions({ extensions: { enforceCredentialProtectionPolicy: true } })
        );
        await win.navigator.credentials.get(makeRequestOptions({ extensions: { credProps: true } }));
        expect(requests).toHaveLength(2);
    });

    test('falls back immediately without a relay and releases the request and abort listener', async () => {
        const { win, doc, origGet } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);
        const controller = new AbortController();
        const cancel = vi.fn();
        doc.addEventListener(mod.CANCEL_EVENT, cancel);
        await expect(
            win.navigator.credentials.get({ ...makeRequestOptions(), signal: controller.signal })
        ).resolves.toEqual({ native: 'get' });
        controller.abort();
        expect(cancel).not.toHaveBeenCalled();
        const request = vi.fn();
        doc.addEventListener(mod.REQUEST_EVENT, request);
        await win.navigator.credentials.get(makeRequestOptions());
        expect(request).toHaveBeenCalledOnce();
        expect(origGet).toHaveBeenCalledTimes(2);
    });

    test('falls back to native when creation or request options fail serialization', async () => {
        const { win, doc, origCreate, origGet } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);

        // Missing rp / user / required strings / invalid BufferSources / throwing getter
        await win.navigator.credentials.create({ publicKey: { rp: null, user: {} } });
        await win.navigator.credentials.create({ publicKey: { rp: { name: 'X' }, user: null } });
        await win.navigator.credentials.create({ publicKey: { rp: { name: 'X' }, user: { id: new Uint8Array([1]) } } });
        await win.navigator.credentials.create({
            publicKey: { rp: {}, user: { id: new Uint8Array([1]), name: 'a', displayName: 'A' } },
        });
        await win.navigator.credentials.create({
            publicKey: {
                rp: { name: 'X' },
                user: { id: 'not-buffer', name: 'a', displayName: 'A' },
                challenge: new Uint8Array([1]),
            },
        });
        await win.navigator.credentials.create({
            publicKey: {
                rp: { name: 'X' },
                user: { id: new Uint8Array([1]), name: 'a', displayName: 'A' },
                challenge: 'not-buffer',
            },
        });
        await win.navigator.credentials.create(
            makeCreationOptions({ excludeCredentials: [{ type: 'public-key', id: 'bad' }] })
        );
        await win.navigator.credentials.create({
            publicKey: {
                get rp() {
                    throw new Error('boom');
                },
            },
        });

        await win.navigator.credentials.get({ publicKey: { challenge: 'not-buffer' } });
        await win.navigator.credentials.get(
            makeRequestOptions({ allowCredentials: [{ type: 'public-key', id: 'bad' }] })
        );
        await win.navigator.credentials.get({
            publicKey: {
                get challenge() {
                    throw new Error('boom');
                },
            },
        });

        expect(origCreate).toHaveBeenCalledTimes(8);
        expect(origGet).toHaveBeenCalledTimes(3);
    });

    test('delegates unsupported extensions to the browser without starting a native ceremony', async () => {
        const { win, doc, origCreate, origGet } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);
        const request = vi.fn();
        doc.addEventListener(mod.REQUEST_EVENT, request);
        const create = makeCreationOptions({ extensions: { credProps: true, largeBlob: { support: 'required' } } });
        const get = makeRequestOptions({ extensions: { prf: { eval: { first: new Uint8Array(32) } } } });
        await win.navigator.credentials.create(create);
        await win.navigator.credentials.create(
            makeCreationOptions({ extensions: Object.create(create.publicKey.extensions) })
        );
        await win.navigator.credentials.create(
            makeCreationOptions({
                extensions: Object.defineProperty({}, 'largeBlob', { value: { support: 'required' } }),
            })
        );
        await win.navigator.credentials.get(get);
        expect(origCreate).toHaveBeenCalledWith(create);
        expect(origCreate).toHaveBeenCalledTimes(3);
        expect(origGet).toHaveBeenCalledWith(get);
        expect(request).not.toHaveBeenCalled();
    });

    test('serializes creation options with Web IDL normalization and builds registration PublicKeyCredential', async () => {
        const { win, doc } = createMockEnv({
            doc: { permissionsPolicy: { allowsFeature: () => true } },
        });
        mod.installPasskeyInterceptor(win, doc);

        let captured;
        doc.addEventListener(mod.REQUEST_EVENT, (event) => {
            captured = JSON.parse(event.detail);
            // Send unrelated/malformed responses first to exercise guards
            doc.dispatchEvent(new CustomEvent(mod.RESPONSE_EVENT, { detail: 123 }));
            doc.dispatchEvent(new CustomEvent(mod.RESPONSE_EVENT, { detail: '{bad json' }));
            doc.dispatchEvent(new CustomEvent(mod.RESPONSE_EVENT, { detail: JSON.stringify({ requestId: 'other' }) }));
            doc.dispatchEvent(
                new CustomEvent(mod.RESPONSE_EVENT, {
                    detail: JSON.stringify({
                        requestId: captured.requestId,
                        action: 'resolve',
                        credential: {
                            id: 'AQID',
                            rawId: 'AQID',
                            type: 'public-key',
                            authenticatorAttachment: 'platform',
                            response: {
                                clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0',
                                authenticatorData: 'AAAA',
                                transports: ['internal'],
                                publicKey: 'BBBB',
                                publicKeyAlgorithm: -7,
                                attestationObject: 'CCCC',
                            },
                            clientExtensionResults: { credProps: { rk: true } },
                        },
                    }),
                })
            );
        });

        const cred = await win.navigator.credentials.create(makeCreationOptions());

        expect(captured.method).toBe('create');
        expect(captured.options.timeout).toBe(60000);
        expect(captured.options.pubKeyCredParams).toEqual([
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
        ]);
        expect(captured.options.excludeCredentials).toEqual([
            { type: 'public-key', id: 'Bgc', transports: ['internal'] },
        ]);
        expect(captured.options.extensions).toEqual({ credProps: true });

        expect(cred).toBeInstanceOf(win.PublicKeyCredential);
        expect(cred.response).toBeInstanceOf(win.AuthenticatorAttestationResponse);
        expect(cred.id).toBe('AQID');
        expect(new Uint8Array(cred.rawId)).toEqual(new Uint8Array([1, 2, 3]));
        expect(cred.authenticatorAttachment).toBe('platform');
        expect(cred.response.getTransports()).toEqual(['internal']);
        expect(cred.response.getAuthenticatorData().byteLength).toBe(3);
        expect(cred.response.getPublicKey().byteLength).toBe(3);
        expect(cred.response.getPublicKeyAlgorithm()).toBe(-7);
        expect(cred.getClientExtensionResults()).toEqual({ credProps: { rk: true } });
        expect(cred.toJSON().id).toBe('AQID');
    });

    test('handles minimal creation options without optional fields or global WebAuthn prototypes', async () => {
        const { win, doc } = createMockEnv({
            win: {
                PublicKeyCredential: undefined,
                AuthenticatorAttestationResponse: undefined,
                AuthenticatorAssertionResponse: undefined,
            },
        });
        mod.installPasskeyInterceptor(win, doc);

        let captured;
        doc.addEventListener(mod.REQUEST_EVENT, (event) => {
            captured = JSON.parse(event.detail);
            const response =
                captured.method === 'create'
                    ? {
                          clientDataJSON: 'AAAA',
                          authenticatorData: 'AAAA',
                          publicKeyAlgorithm: -7,
                          attestationObject: 'AAAA',
                      }
                    : {
                          clientDataJSON: 'AAAA',
                          authenticatorData: 'BBBB',
                          signature: 'CCCC',
                      };
            doc.dispatchEvent(
                new CustomEvent(mod.RESPONSE_EVENT, {
                    detail: JSON.stringify({
                        requestId: captured.requestId,
                        action: 'resolve',
                        credential: {
                            id: 'AQID',
                            rawId: 'AQID',
                            type: 'public-key',
                            response,
                        },
                    }),
                })
            );
        });

        const cred = await win.navigator.credentials.create({
            publicKey: {
                rp: { name: 'Example' },
                user: { id: new Uint8Array([1]), name: 'u', displayName: 'U' },
                challenge: new Uint8Array([2]),
                pubKeyCredParams: [],
                authenticatorSelection: {},
                extensions: {},
            },
        });

        expect('timeout' in captured.options).toBe(false);
        expect('extensions' in captured.options).toBe(false);
        expect('id' in captured.options.rp).toBe(false);
        expect(captured.options.pubKeyCredParams).toEqual([]);
        expect(cred.authenticatorAttachment).toBeNull();
        expect(cred.response.getPublicKey()).toBeNull();
        expect(cred.response.getTransports()).toEqual([]);
        expect(cred.getClientExtensionResults()).toEqual({});

        // Also test creation without authenticatorSelection and get without AuthenticatorAssertionResponse
        await win.navigator.credentials.create({
            publicKey: {
                rp: { name: 'Example' },
                user: { id: new Uint8Array([1]), name: 'u', displayName: 'U' },
                challenge: new Uint8Array([2]),
                pubKeyCredParams: [],
            },
        });
        expect('authenticatorSelection' in captured.options).toBe(false);

        const assertCred = await win.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([1]) } });
        expect(assertCred.id).toBe('AQID');
    });

    test('serializes request options and builds authentication PublicKeyCredential (with and without userHandle)', async () => {
        const { win, doc } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);

        let callCount = 0;
        doc.addEventListener(mod.REQUEST_EVENT, (event) => {
            callCount++;
            const req = JSON.parse(event.detail);
            doc.dispatchEvent(
                new CustomEvent(mod.RESPONSE_EVENT, {
                    detail: JSON.stringify({
                        requestId: req.requestId,
                        action: 'resolve',
                        credential: {
                            id: 'AQID',
                            rawId: 'AQID',
                            type: 'public-key',
                            authenticatorAttachment: 'platform',
                            response: {
                                clientDataJSON: 'AAAA',
                                authenticatorData: 'BBBB',
                                signature: 'CCCC',
                                ...(callCount === 1 ? { userHandle: 'DDDD' } : {}),
                            },
                            clientExtensionResults: {},
                        },
                    }),
                })
            );
        });

        const cred1 = await win.navigator.credentials.get(makeRequestOptions());
        expect(cred1).toBeInstanceOf(win.PublicKeyCredential);
        expect(cred1.response).toBeInstanceOf(win.AuthenticatorAssertionResponse);
        expect(cred1.response.userHandle).toBeInstanceOf(ArrayBuffer);

        // Minimal get options (no timeout, rpId, allowCredentials, userVerification, hints)
        const cred2 = await win.navigator.credentials.get({
            publicKey: { challenge: new Uint8Array([1, 2]) },
        });
        expect(cred2.response.userHandle).toBeNull();
    });

    test('handles fallback, reject (DOMException & TypeError), invalid credential fallback, and concurrent call fallback', async () => {
        const { win, doc, origGet } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);

        const responses = [
            { action: 'fallback' },
            { action: 'reject', errorName: 'SecurityError' },
            { action: 'reject', errorName: 'TypeError' },
            { action: 'reject' },
            { action: 'resolve', credential: { rawId: '!!!not-valid-base64!!!', response: {} } },
        ];

        let activeRequestId = null;
        doc.addEventListener(mod.REQUEST_EVENT, (event) => {
            event.preventDefault();
            const req = JSON.parse(event.detail);
            activeRequestId = req.requestId;
            if (responses.length > 0) {
                const next = responses.shift();
                doc.dispatchEvent(
                    new CustomEvent(mod.RESPONSE_EVENT, {
                        detail: JSON.stringify({ requestId: req.requestId, ...next }),
                    })
                );
            }
        });

        await expect(win.navigator.credentials.get(makeRequestOptions())).resolves.toEqual({ native: 'get' });
        await expect(win.navigator.credentials.get(makeRequestOptions())).rejects.toMatchObject({
            name: 'SecurityError',
        });
        await expect(win.navigator.credentials.get(makeRequestOptions())).rejects.toBeInstanceOf(TypeError);
        await expect(win.navigator.credentials.get(makeRequestOptions())).rejects.toMatchObject({
            name: 'NotAllowedError',
        });
        await expect(win.navigator.credentials.get(makeRequestOptions())).resolves.toEqual({ native: 'get' });

        // Concurrent request while first is pending falls back to native
        const pending = win.navigator.credentials.get(makeRequestOptions());
        await expect(win.navigator.credentials.get(makeRequestOptions())).resolves.toEqual({ native: 'get' });

        // Settle pending request
        doc.dispatchEvent(
            new CustomEvent(mod.RESPONSE_EVENT, {
                detail: JSON.stringify({ requestId: activeRequestId, action: 'fallback' }),
            })
        );
        await expect(pending).resolves.toEqual({ native: 'get' });
        expect(origGet).toHaveBeenCalledTimes(4);
    });

    test('handles pre-aborted and in-flight AbortSignal with custom reason and default AbortError', async () => {
        const { win, doc } = createMockEnv();
        mod.installPasskeyInterceptor(win, doc);

        // Pre-aborted with custom reason
        const ctrl1 = new AbortController();
        const customReason = new Error('cancelled by app');
        ctrl1.abort(customReason);
        await expect(win.navigator.credentials.get({ ...makeRequestOptions(), signal: ctrl1.signal })).rejects.toBe(
            customReason
        );

        // Pre-aborted with undefined reason
        const fakeSignal = Object.create(AbortSignal.prototype);
        Object.defineProperty(fakeSignal, 'aborted', { value: true });
        Object.defineProperty(fakeSignal, 'reason', { value: undefined });
        await expect(
            win.navigator.credentials.get({ ...makeRequestOptions(), signal: fakeSignal })
        ).rejects.toMatchObject({ name: 'AbortError' });

        // In-flight abort sends CANCEL_EVENT and cleans up
        const ctrl2 = new AbortController();
        const cancels = [];
        doc.addEventListener(mod.CANCEL_EVENT, (e) => cancels.push(JSON.parse(e.detail)));

        doc.addEventListener(mod.REQUEST_EVENT, (event) => event.preventDefault(), { once: true });
        const options = { ...makeRequestOptions(), signal: ctrl2.signal };
        const pending = win.navigator.credentials.get(options);
        delete options.signal;
        ctrl2.abort(new DOMException('User cancelled', 'AbortError'));
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(cancels).toHaveLength(1);
        expect(typeof cancels[0].requestId).toBe('string');

        // Normal completion removes abort listener cleanly
        const ctrl3 = new AbortController();
        doc.addEventListener(
            mod.REQUEST_EVENT,
            (e) => {
                const req = JSON.parse(e.detail);
                doc.dispatchEvent(
                    new CustomEvent(mod.RESPONSE_EVENT, {
                        detail: JSON.stringify({ requestId: req.requestId, action: 'fallback' }),
                    })
                );
            },
            { once: true }
        );
        await expect(win.navigator.credentials.get({ ...makeRequestOptions(), signal: ctrl3.signal })).resolves.toEqual(
            { native: 'get' }
        );
    });

    test('handles cross-realm ArrayBuffer via Object.prototype.toString fallback', async () => {
        const { win, doc } = createMockEnv({
            win: {
                ArrayBuffer: Object.assign(function FakeAB() {}, { isView: ArrayBuffer.isView }),
            },
        });
        mod.installPasskeyInterceptor(win, doc);

        let captured;
        doc.addEventListener(mod.REQUEST_EVENT, (e) => {
            captured = JSON.parse(e.detail);
            doc.dispatchEvent(
                new CustomEvent(mod.RESPONSE_EVENT, {
                    detail: JSON.stringify({ requestId: captured.requestId, action: 'fallback' }),
                })
            );
        });

        await win.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([1, 2, 3]).buffer } });
        expect(captured.options.challenge).toBe('AQID');
    });
});
