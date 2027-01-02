import fs from 'node:fs';
import path from 'node:path';

import { beforeEach, describe, expect, test, vi } from 'vitest';

let logErrorMock;
let options;

beforeEach(async () => {
    document.body.innerHTML = fs.readFileSync(
        path.join(import.meta.dirname, '../../web-extension/options.html'),
        'utf8'
    );

    vi.stubGlobal(
        'getSettings',
        vi.fn(() => Promise.resolve({ submitafterfill: true, defaultfolder: 'Muh' }))
    );
    logErrorMock = vi.fn();
    vi.stubGlobal('logError', logErrorMock);

    options = await import('gopassbridge/web-extension/options.js');
});

describe('Init', () => {
    test('Fills checkboxes from localstore', async () => {
        await options.init();
        expect(document.getElementById('submitafterfill').checked).toBe(true);
        expect(document.getElementById('markfields').checked).toBe(false);
    });

    test('Fills input fields from localstore', async () => {
        await options.init();
        const textinput = document.getElementById('defaultfolder');
        expect(textinput.value).toBe('Muh');
    });

    test('Initializes clear button listener', async () => {
        await options.init();
        document.getElementById('clear').click();
        expect(browser.storage.sync.clear.mock.calls.length).toBe(1);
    });

    test('Initializes checkbox listener', async () => {
        await options.init();
        document.getElementById('markfields').click();
        expect(browser.storage.sync.set.mock.calls).toEqual([[{ markfields: true }]]);
    });

    test('Handles missing clear button safely', async () => {
        document.getElementById('clear').remove();
        await options.init();
    });

    test('Ignores settings keys without matching elements', async () => {
        global.getSettings.mockResolvedValue({ nonExistentId: 'value', defaultfolder: 'Folder' });
        await options.init();
        expect(document.getElementById('defaultfolder').value).toBe('Folder');
    });

    test('Disables passkey toggle with tooltip when scripting API is unavailable', async () => {
        global.getSettings.mockResolvedValue({ usepasskeys: true, defaultfolder: 'Muh' });
        delete browser.scripting;

        await options.init();
        const checkbox = document.getElementById('usepasskeys');
        const label = checkbox.closest('label');
        expect(checkbox.disabled).toBe(true);
        expect(checkbox.checked).toBe(false);
        expect(label.title).toBe('__translated_optionsUsePasskeysUnsupportedTitle__');
        expect(label.classList.contains('disabled')).toBe(true);
    });

    test('Handles missing passkeys checkbox or wrapper label safely when unsupported', async () => {
        delete browser.scripting;

        const checkbox = document.getElementById('usepasskeys');
        const label = checkbox.closest('label');
        label.replaceWith(checkbox);
        await options.init();
        expect(checkbox.disabled).toBe(true);

        checkbox.remove();
        await options.init();
    });

    test('Verifies passkey scripting support when enabling usepasskeys toggle', async () => {
        browser.runtime.sendMessage.mockResolvedValueOnce(true);
        await options.init();

        const checkbox = document.getElementById('usepasskeys');
        checkbox.click();
        await vi.advanceTimersByTimeAsync(0);

        expect(browser.storage.sync.set).toHaveBeenCalledWith({ usepasskeys: true });
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ type: 'SYNC_PASSKEY_SCRIPTS' });
        expect(checkbox.disabled).toBe(false);
        expect(checkbox.checked).toBe(true);

        // Unchecking saves directly without sending SYNC_PASSKEY_SCRIPTS
        browser.runtime.sendMessage.mockClear();
        checkbox.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(browser.storage.sync.set).toHaveBeenLastCalledWith({ usepasskeys: false });
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();

        // Re-enabling on a browser that rejects world: MAIN disables checkbox and reverts setting
        browser.runtime.sendMessage.mockResolvedValueOnce(false);
        checkbox.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(checkbox.disabled).toBe(true);
        expect(checkbox.checked).toBe(false);
        expect(checkbox.closest('label').title).toBe('__translated_optionsUsePasskeysUnsupportedTitle__');
        expect(checkbox.closest('label').classList.contains('disabled')).toBe(true);
        expect(browser.storage.sync.set).toHaveBeenLastCalledWith({ usepasskeys: false });
    });

    test('Logs errors if passkey support check fails', async () => {
        browser.runtime.sendMessage.mockRejectedValueOnce(new Error('disconnected'));
        await options.init();
        document.getElementById('usepasskeys').click();
        await vi.advanceTimersByTimeAsync(0);
        expect(logErrorMock).toHaveBeenCalledWith(expect.any(Error));
    });
});

describe('onTextInputChange', () => {
    test('updates storage', () => {
        options.init();
        options._onTextinputChange({ target: { id: 'muh', value: 'maeh' } });
        expect(browser.storage.sync.set.mock.calls).toEqual([[{ muh: 'maeh' }]]);
    });

    test('shows saving indicator', async () => {
        options.init();
        options._onTextinputChange({ target: { id: 'muh', value: 'maeh' } });
        await vi.advanceTimersByTimeAsync(0);
        expect(document.getElementById('savingindicator').classList.contains('saved')).toBe(true);
    });
});

describe('savingindicator', () => {
    test('is shown and hidden', () => {
        options._showSavingIndicator();
        // Call it a second time to trigger the clearTimeout logic
        options._showSavingIndicator();
        expect(document.getElementById('savingindicator').classList.contains('saved')).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(document.getElementById('savingindicator').classList.contains('saved')).toBe(false);
    });
});
