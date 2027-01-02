import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('service_worker', () => {
    let importScriptsMock;

    beforeEach(() => {
        importScriptsMock = vi.fn();
        vi.stubGlobal('importScripts', importScriptsMock);
    });

    it('should import required scripts', async () => {
        await import(`../../web-extension/service_worker.js`);

        expect(importScriptsMock).toHaveBeenCalledTimes(4);
        expect(importScriptsMock).toHaveBeenNthCalledWith(1, 'vendor/browser-polyfill.js');
        expect(importScriptsMock).toHaveBeenNthCalledWith(2, 'generic.js');
        expect(importScriptsMock).toHaveBeenNthCalledWith(3, 'passkey_background.js');
        expect(importScriptsMock).toHaveBeenNthCalledWith(4, 'background.js');
    });
});
