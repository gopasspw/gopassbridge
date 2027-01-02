import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

describe('passkey_picker', () => {
    let picker;
    let closeSpy;

    beforeEach(async () => {
        document.body.innerHTML = fs.readFileSync(
            path.join(import.meta.dirname, '../../web-extension/passkey_picker.html'),
            'utf8'
        );
        closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
        window.history.replaceState({}, '', '/passkey_picker.html?requestId=req-123');
        picker = await import('gopassbridge/web-extension/passkey_picker.js');
    });

    test('closes immediately when requestId is missing', async () => {
        window.history.replaceState({}, '', '/passkey_picker.html');
        await picker.initPasskeyPicker();
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    test('closes when the background session is missing or rejects', async () => {
        browser.runtime.sendMessage.mockResolvedValueOnce(null);
        await picker.initPasskeyPicker();
        expect(closeSpy).toHaveBeenCalledTimes(1);

        browser.runtime.sendMessage.mockRejectedValueOnce(new Error('gone'));
        await picker.initPasskeyPicker();
        expect(closeSpy).toHaveBeenCalledTimes(2);
    });

    test('offers browser fallback for zero matches and keeps an active chooser connected', async () => {
        browser.runtime.sendMessage.mockResolvedValueOnce({ origin: 'https://example.com', candidates: [] });
        await picker.initPasskeyPicker();
        expect(document.getElementById('passkey_list').textContent).toBe('__translated_passkeyPickerNoMatches__');
        expect(document.activeElement.id).toBe('passkey_fallback');
        browser.runtime.sendMessage.mockResolvedValue({ ok: true });
        await vi.advanceTimersByTimeAsync(41000);
        expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(3);
        expect(browser.runtime.sendMessage).toHaveBeenLastCalledWith({
            type: 'PASSKEY_PICKER_PING',
            requestId: 'req-123',
        });
        expect(closeSpy).not.toHaveBeenCalled();
        document.getElementById('passkey_fallback').click();
        await vi.advanceTimersByTimeAsync(41000);
        expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(4);
        expect(closeSpy).toHaveBeenCalledOnce();
    });

    test('closes a stale picker when the worker loses the session', async () => {
        browser.runtime.sendMessage.mockResolvedValueOnce({ origin: 'https://example.com', candidates: [] });
        await picker.initPasskeyPicker();
        browser.runtime.sendMessage.mockRejectedValueOnce(new Error('gone'));
        await vi.advanceTimersByTimeAsync(20000);
        expect(closeSpy).toHaveBeenCalledOnce();
    });

    test('renders candidates safely via textContent and submits selection once', async () => {
        browser.runtime.sendMessage.mockResolvedValueOnce({
            origin: 'https://login.example.com',
            candidates: [
                {
                    id: 'cred-1',
                    entry: 'passkeys/example.com/alice',
                    user_name: 'alice',
                    user_display_name: 'Alice <img src=x>',
                },
                {
                    id: 'cred-2',
                    entry: 'passkeys/example.com/bob',
                    user_name: 'bob',
                    user_display_name: 'bob',
                },
                {
                    id: 'cred-3',
                    entry: 'passkeys/example.com/noname',
                    user_name: '',
                    user_display_name: '',
                },
            ],
        });

        await picker.initPasskeyPicker();

        expect(document.title).toBe('__translated_passkeyPickerTitle__');
        expect(document.getElementById('passkey_origin').textContent).toBe('https://login.example.com');
        const buttons = document.querySelectorAll('#passkey_list button');
        expect(buttons).toHaveLength(3);
        expect(buttons[0].querySelector('.passkey-user').textContent).toBe('Alice <img src=x>');
        expect(buttons[0].querySelector('.passkey-meta').textContent).toBe('alice — passkeys/example.com/alice');
        expect(buttons[0].querySelector('img')).toBeNull();
        expect(buttons[1].querySelector('.passkey-user').textContent).toBe('bob');
        expect(buttons[1].querySelector('.passkey-meta').textContent).toBe('passkeys/example.com/bob');
        expect(buttons[2].querySelector('.passkey-user').textContent).toBe('passkeys/example.com/noname');

        // Clicking candidate submits once (second click is ignored)
        browser.runtime.sendMessage.mockResolvedValueOnce({ ok: true });
        buttons[0].click();
        buttons[1].click();
        await Promise.resolve();
        await Promise.resolve();

        expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(2);
        expect(browser.runtime.sendMessage).toHaveBeenNthCalledWith(2, {
            type: 'PASSKEY_PICKER_RESULT',
            requestId: 'req-123',
            action: 'select',
            credentialId: 'cred-1',
        });
        expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    test('handles fallback button, cancel button, Escape key, and sendMessage rejection', async () => {
        browser.runtime.sendMessage.mockResolvedValueOnce({
            origin: '',
            candidates: [{ id: 'c1', entry: 'passkeys/example.com/a', user_name: 'a', user_display_name: '' }],
        });
        await picker.initPasskeyPicker();

        browser.runtime.sendMessage.mockRejectedValueOnce(new Error('closed'));
        document.getElementById('passkey_fallback').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(browser.runtime.sendMessage).toHaveBeenLastCalledWith({
            type: 'PASSKEY_PICKER_RESULT',
            requestId: 'req-123',
            action: 'fallback',
        });
        expect(closeSpy).toHaveBeenCalledTimes(1);

        // Fresh init for cancel button
        document.body.innerHTML = fs.readFileSync(
            path.join(import.meta.dirname, '../../web-extension/passkey_picker.html'),
            'utf8'
        );
        browser.runtime.sendMessage.mockResolvedValueOnce({
            origin: 'https://example.com',
            candidates: [{ id: 'c1', entry: 'passkeys/example.com/a', user_name: 'a', user_display_name: '' }],
        });
        await picker.initPasskeyPicker();
        browser.runtime.sendMessage.mockResolvedValueOnce({ ok: true });
        document.getElementById('passkey_cancel').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(browser.runtime.sendMessage).toHaveBeenLastCalledWith({
            type: 'PASSKEY_PICKER_RESULT',
            requestId: 'req-123',
            action: 'cancel',
        });

        // Fresh init for Escape key (ignoring other keys)
        document.body.innerHTML = fs.readFileSync(
            path.join(import.meta.dirname, '../../web-extension/passkey_picker.html'),
            'utf8'
        );
        browser.runtime.sendMessage.mockResolvedValueOnce({
            origin: 'https://example.com',
            candidates: [{ id: 'c1', entry: 'passkeys/example.com/a', user_name: 'a', user_display_name: '' }],
        });
        await picker.initPasskeyPicker();
        browser.runtime.sendMessage.mockResolvedValueOnce({ ok: true });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        expect(browser.runtime.sendMessage).not.toHaveBeenLastCalledWith(
            expect.objectContaining({ type: 'PASSKEY_PICKER_RESULT' })
        );
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await Promise.resolve();
        await Promise.resolve();
        expect(browser.runtime.sendMessage).toHaveBeenLastCalledWith({
            type: 'PASSKEY_PICKER_RESULT',
            requestId: 'req-123',
            action: 'cancel',
        });
    });
});
