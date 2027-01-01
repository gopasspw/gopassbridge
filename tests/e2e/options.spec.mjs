import { expect, test } from './setup/fixtures.mjs';

test.beforeEach(async ({ page, extensionId }) => {
    await page.goto(`chrome-extension://${extensionId}/options.html`);
});

test('options page loads successfully', async ({ page }) => {
    await expect(page).toHaveTitle('gopass bridge settings');
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await expect(page.locator('#defaultfolder')).toHaveValue('Account');
});

test('can set custom options', async ({ page }) => {
    const passwordLengthInput = page.locator('#defaultpasswordlength');
    const defaultFolderInput = page.locator('#defaultfolder');

    await expect(passwordLengthInput).toHaveValue('24');
    await expect(defaultFolderInput).toHaveValue('Account');

    await passwordLengthInput.fill('100');
    await defaultFolderInput.fill('TestFolder');

    const savingIndicator = page.locator('#savingindicator');
    await expect(savingIndicator).toHaveClass(/saved/);
    await expect(savingIndicator).not.toHaveClass(/saved/);

    await page.reload();

    await expect(passwordLengthInput).toHaveValue('100');
    await expect(defaultFolderInput).toHaveValue('TestFolder');
});

test('can toggle checkbox options and omit keys', async ({ page }) => {
    const markFields = page.locator('#markfields');
    const sendNotifications = page.locator('#sendnotifications');
    const submitAfterFill = page.locator('#submitafterfill');
    const handleAuthRequests = page.locator('#handleauthrequests');
    const appendLoginToName = page.locator('#appendlogintoname');
    const omitKeys = page.locator('#omitkeys');

    await expect(markFields).toBeChecked();
    await expect(sendNotifications).toBeChecked();
    await expect(submitAfterFill).toBeChecked();
    await expect(handleAuthRequests).toBeChecked();
    await expect(appendLoginToName).not.toBeChecked();
    await expect(omitKeys).toHaveValue('otpauth,totp');

    await markFields.uncheck();
    await sendNotifications.uncheck();
    await submitAfterFill.uncheck();
    await handleAuthRequests.uncheck();
    await appendLoginToName.check();
    await omitKeys.fill('otpauth,totp,pin');

    const savingIndicator = page.locator('#savingindicator');
    await expect(savingIndicator).toHaveClass(/saved/);
    await expect(savingIndicator).not.toHaveClass(/saved/);

    await page.reload();

    await expect(markFields).not.toBeChecked();
    await expect(sendNotifications).not.toBeChecked();
    await expect(submitAfterFill).not.toBeChecked();
    await expect(handleAuthRequests).not.toBeChecked();
    await expect(appendLoginToName).toBeChecked();
    await expect(omitKeys).toHaveValue('otpauth,totp,pin');
});

test('can reset options to defaults', async ({ page }) => {
    const defaultFolderInput = page.locator('#defaultfolder');
    const markFields = page.locator('#markfields');
    const savingIndicator = page.locator('#savingindicator');

    await expect(defaultFolderInput).toHaveValue('Account');
    await expect(markFields).toBeChecked();

    await defaultFolderInput.fill('CustomFolder');
    await markFields.uncheck();

    await expect(savingIndicator).toHaveClass(/saved/);
    await expect(savingIndicator).not.toHaveClass(/saved/);

    await page.locator('#clear').click();

    await expect(savingIndicator).toHaveClass(/saved/);
    await expect(savingIndicator).not.toHaveClass(/saved/);

    await expect(defaultFolderInput).toHaveValue('Account');
    await expect(markFields).toBeChecked();

    await page.reload();

    await expect(defaultFolderInput).toHaveValue('Account');
    await expect(markFields).toBeChecked();
});
