import { beforeEach, describe, expect, test, vi } from 'vitest';

describe('onEntryData', () => {
    let details;
    let loginElement;

    beforeEach(async () => {
        global.LAST_DETAIL_VIEW_PREFIX = 'PREFIX';
        global.copyToClipboard = vi.fn();
        global.sendNativeAppMessage = vi.fn();
        global.getLocalStorageKey = vi.fn();
        global.setLocalStorageKey = vi.fn();
        global.urlDomain = vi.fn(() => 'domain.test');
        global.currentTabId = 42;
        global.currentPageUrl = 'http://other.test';
        global.re_weburl = /https:\/\/.*/;
        global.logAndDisplayError = vi.fn();
        global.openURLOnEvent = vi.fn((event) => {
            event.preventDefault();
        });
        global.getSettings = vi.fn();
        global.getSettings.mockResolvedValue({ omitkeys: 'otpauth, muh' });

        details = await import('gopassbridge/web-extension/details.js');

        document.body.innerHTML = '';
        loginElement = document.createElement('div');
        loginElement.classList.add('login');
        loginElement.textContent = 'secret/entry';
        document.body.appendChild(loginElement);
    });

    describe('with already opened detail view', () => {
        beforeEach(() => {
            const detailView = document.createElement('div');
            detailView.classList.add('detail-view');
            document.body.appendChild(detailView);
        });

        test('closes view', async () => {
            await details.onEntryData(loginElement, {});
            expect(document.getElementsByClassName('detail-view').length).toBe(0);
            expect(global.browser.storage.local.remove.mock.calls).toEqual([['PREFIXdomain.test']]);
            expect(global.setLocalStorageKey.mock.calls.length).toBe(0);
        });
    });

    test('with detail view opened on another element closes other view and opens new one', async () => {
        const otherLogin = document.createElement('div');
        document.body.appendChild(otherLogin);
        const otherDetailView = document.createElement('div');
        otherDetailView.classList.add('detail-view');
        document.body.appendChild(otherDetailView);

        loginElement = document.createElement('div');
        loginElement.classList.add('login');
        loginElement.textContent = 'secret/entry';
        document.body.appendChild(loginElement);

        await details.onEntryData(loginElement, { hallo: 'welt' });
        expect(document.getElementsByClassName('detail-view').length).toBe(1);
        expect(loginElement.nextSibling.classList.contains('detail-view')).toBe(true);
        expect(document.getElementsByClassName('detail-view')[0]).not.toBe(otherDetailView);
    });

    describe('with closed detail view', () => {
        test('creates new detail view', async () => {
            await details.onEntryData(loginElement, { hallo: 'welt' });
            expect(document.getElementsByClassName('detail-view').length).toBe(1);
            expect(global.browser.storage.local.remove.mock.calls).toEqual([['PREFIXdomain.test']]);
            expect(global.setLocalStorageKey.mock.calls).toEqual([['PREFIXdomain.test', 'secret/entry']]);
        });

        test('string values', async () => {
            await details.onEntryData(loginElement, { hallo: 'welt' });
            expect(document.getElementsByClassName('detail-key')[0].textContent).toBe('hallo:');
            expect(document.getElementsByClassName('detail-clickable-value')[0].textContent).toBe('welt');
        });

        test('empty values', async () => {
            await details.onEntryData(loginElement, { hallo: null, welt: undefined, empty: '' });
            expect(document.getElementsByClassName('detail-key').length).toBe(0);
            expect(document.getElementsByClassName('detail-clickable-value').length).toBe(0);
        });

        test('filtered keys', async () => {
            await details.onEntryData(loginElement, { muh: 'value' });
            expect(document.getElementsByClassName('detail-key').length).toBe(0);
            expect(document.getElementsByClassName('detail-clickable-value').length).toBe(0);
        });

        test('filtered keys is case-insensitive', async () => {
            await details.onEntryData(loginElement, { MuH: 'value' });
            expect(document.getElementsByClassName('detail-key').length).toBe(0);
            expect(document.getElementsByClassName('detail-clickable-value').length).toBe(0);
        });

        test('filtered keys always hides "password"', async () => {
            await details.onEntryData(loginElement, { password: 'value' });
            expect(document.getElementsByClassName('detail-key').length).toBe(0);
            expect(document.getElementsByClassName('detail-clickable-value').length).toBe(0);
        });

        test('filtered keys always hides "Password"', async () => {
            await details.onEntryData(loginElement, { Password: 'value' });
            expect(document.getElementsByClassName('detail-key').length).toBe(0);
            expect(document.getElementsByClassName('detail-clickable-value').length).toBe(0);
        });

        test('filtered keys always hides "passkey"', async () => {
            await details.onEntryData(loginElement, { passkey: '{"key":"secret"}', Passkey: '{"key":"secret"}' });
            expect(document.getElementsByClassName('detail-key').length).toBe(0);
            expect(document.getElementsByClassName('detail-clickable-value').length).toBe(0);
        });

        test('url values', async () => {
            await details.onEntryData(loginElement, { hallo: 'https://hallo.welt.test' });
            expect(document.getElementsByClassName('detail-key')[0].textContent).toBe('hallo:');
            expect(document.getElementsByTagName('a')[0].textContent).toBe('https://hallo.welt.test');
        });

        test('nested values', async () => {
            await details.onEntryData(loginElement, { hallo: { holla: 'waldfee', list: ['wald', 'fee'] } });
            const keys = document.getElementsByClassName('detail-key');
            expect(keys.length).toBe(3);
            expect(keys[0].textContent).toBe('hallo:');
            expect(keys[1].textContent).toBe('holla:');
            expect(keys[2].textContent).toBe('list:');

            const values = document.getElementsByClassName('detail-clickable-value');
            expect(values.length).toBe(3);
            expect(values[0].textContent).toBe('waldfee');
            expect(values[1].textContent).toBe('wald');
            expect(values[2].textContent).toBe('fee');

            expect(document.getElementsByClassName('detail-nested').length).toBe(2);
        });
    });

    describe('click handlers', () => {
        beforeEach(() => {
            global.browser.tabs.onUpdated = {
                addListener: vi.fn(),
                removeListener: vi.fn(),
            };
            return details.onEntryData(loginElement, { somevalue: 'avalue', somurl: 'https://someurl.test' });
        });

        test('handles value copy clicks', () => {
            document.getElementsByClassName('detail-clickable-value')[0].click();
            expect(global.copyToClipboard.mock.calls).toEqual([['avalue']]);
        });

        test('url clicks', () => {
            document.getElementsByTagName('a')[0].click();
            expect(global.openURLOnEvent.mock.calls[0][0].target.href).toEqual('https://someurl.test/');
        });
    });

    describe('restoreDetailView', () => {
        test('does nothing if no matching login found', async () => {
            global.getLocalStorageKey.mockResolvedValue('another/key');
            await details.restoreDetailView();
            expect(document.getElementsByClassName('detail-view').length).toBe(0);
            expect(global.getLocalStorageKey.mock.calls).toEqual([['PREFIXdomain.test']]);
        });

        test('does nothing if no value is returned', async () => {
            global.getLocalStorageKey.mockResolvedValue(null);
            await details.restoreDetailView();
            expect(document.getElementsByClassName('detail-view').length).toBe(0);
            expect(global.getLocalStorageKey.mock.calls).toEqual([['PREFIXdomain.test']]);
        });

        test('recreates detail-view if login matches', async () => {
            global.getLocalStorageKey.mockResolvedValue('secret/entry');
            global.sendNativeAppMessage.mockResolvedValue({ some: 'value' });
            await details.restoreDetailView();
            expect(document.getElementsByClassName('detail-view').length).toBe(1);
            expect(global.getLocalStorageKey.mock.calls).toEqual([['PREFIXdomain.test']]);
        });
    });
});
