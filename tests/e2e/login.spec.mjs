import { expect, test } from './setup/fixtures.mjs';

const MARKED_FIELD_BORDER = '3px solid rgb(0, 0, 255)';

async function setCheckboxOption(page, extensionId, selector, checked) {
    await page.goto(`chrome-extension://${extensionId}/options.html`);
    const checkbox = page.locator(selector);
    const savingIndicator = page.locator('#savingindicator');

    // Wait for defaults to initialize before modifying
    await expect(page.locator('#defaultfolder')).toHaveValue('Account');

    if (checked) {
        await checkbox.check();
    } else {
        await checkbox.uncheck();
    }
    await expect(savingIndicator).toHaveClass(/saved/);
    await expect(savingIndicator).not.toHaveClass(/saved/);
}

test('marks login fields when opening popup', async ({ page, testServer, actionPopup }) => {
    await page.goto(testServer.url('/login'));

    const username = page.locator('#username');
    const password = page.locator('#password');
    await expect(username).not.toHaveCSS('border', MARKED_FIELD_BORDER);
    await expect(password).not.toHaveCSS('border', MARKED_FIELD_BORDER);

    await actionPopup.open();

    await expect(username).toHaveCSS('border', MARKED_FIELD_BORDER);
    await expect(password).toHaveCSS('border', MARKED_FIELD_BORDER);
});

test('does not mark login fields when markfields option is disabled', async ({
    page,
    extensionId,
    gopass,
    testServer,
    actionPopup,
}) => {
    gopass.insert('example.test/alice', 'super-secret-pass\nlogin: alice\n');

    await setCheckboxOption(page, extensionId, '#markfields', false);
    await page.goto(testServer.url('/login'));

    await actionPopup.open();
    // Wait until host query completes, confirming popup initialization finished
    await actionPopup.waitForSelector('.entry button.login');

    await expect(page.locator('#username')).not.toHaveCSS('border', MARKED_FIELD_BORDER);
    await expect(page.locator('#password')).not.toHaveCSS('border', MARKED_FIELD_BORDER);
});

test('fills and submits login form from popup', async ({ page, gopass, testServer, actionPopup }) => {
    gopass.insert('example.test/alice', 'super-secret-pass\nlogin: alice\n');

    await page.goto(testServer.url('/login'));
    await actionPopup.open();
    await actionPopup.click('.entry button.login');

    await expect(page.locator('#result')).toHaveText('username=alice&password=super-secret-pass');
});

test('fills login form without submitting when submitafterfill is disabled', async ({
    page,
    extensionId,
    gopass,
    testServer,
    actionPopup,
}) => {
    gopass.insert('example.test/alice', 'super-secret-pass\nlogin: alice\n');

    await setCheckboxOption(page, extensionId, '#submitafterfill', false);
    await page.goto(testServer.url('/login'));

    await actionPopup.open();
    await actionPopup.click('.entry button.login');

    await expect(page.locator('#username')).toHaveValue('alice');
    await expect(page.locator('#password')).toHaveValue('super-secret-pass');

    // Popup closes once LOGIN_TAB and the submitafterfill check complete
    await actionPopup.waitForClose();
    await expect(page).toHaveURL(/\/login$/);
});

test('opens entry URL in a new tab and fills login form', async ({
    context,
    page,
    gopass,
    testServer,
    actionPopup,
}) => {
    const loginUrl = testServer.url('/login');
    gopass.insert('example.test/open-tab', `open-tab-pass\nlogin: bob\nurl: ${loginUrl}\n`);

    await page.goto(testServer.url('/'));

    const newPagePromise = context.waitForEvent('page');
    await actionPopup.open();
    await actionPopup.click('.entry button.open');

    const newPage = await newPagePromise;
    await expect(newPage.locator('#result')).toHaveText('username=bob&password=open-tab-pass');
});

test('authenticates HTTP Basic Auth request via auth popup', async ({ context, serviceWorker, gopass, testServer }) => {
    const basicAuthUrl = testServer.url('/basic-auth');
    gopass.insert('example.test/basic-user', 'basic-secret-pass\nlogin: carol\n');
    testServer.setBasicAuth('carol', 'basic-secret-pass');

    const authPopupPromise = context.waitForEvent('page', (p) => p.url().includes('authUrl'));
    await serviceWorker.evaluate((url) => chrome.tabs.create({ url }), basicAuthUrl);

    const authPopup = await authPopupPromise;
    await expect(authPopup.locator('#auth_login')).toBeVisible();
    await expect(authPopup.locator('#auth_login_url')).toHaveText(basicAuthUrl);

    const entry = authPopup.locator('.entry button.login').filter({ hasText: 'example.test/basic-user' });
    await expect(entry).toBeVisible();
    await entry.click();

    let authPage;
    await expect
        .poll(() => {
            authPage = context.pages().find((p) => p.url() === basicAuthUrl);
            return Boolean(authPage);
        })
        .toBe(true);

    await expect(authPage.locator('#auth-ok')).toHaveText('Authenticated as carol');
});
