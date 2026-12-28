import { test, expect, openAs, signIn } from './site.js';

const cssVar = (page, name) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);

// The radio button itself is hidden behind its card
const pickOtherTheme = (page) => page.locator('.theme-card:not(:has(:checked))').first().click();

test('appearance changes preview, and reach visitors only once saved', async ({ page, browser, site }) => {
  await openAs(page, 'admin', '#/admin');
  const before = await cssVar(page, '--accent');
  await pickOtherTheme(page);
  await expect.poll(() => cssVar(page, '--accent')).not.toBe(before);
  const accent = await cssVar(page, '--accent');

  await page.getByRole('link', { name: 'All recipes' }).click(); // leaves without saving
  await expect.poll(() => cssVar(page, '--accent')).toBe(before);

  await page.goto('/#/admin');
  await pickOtherTheme(page);
  await page.getByLabel('Site name').fill('Test Kitchen');
  await page.getByRole('button', { name: 'Save appearance' }).click();
  await expect(page.locator('#msg-look')).toContainText('Saved.');

  const visitor = await browser.newPage();
  await visitor.goto(site.url);
  await expect(visitor.getByRole('heading', { level: 1 })).toHaveText('Test Kitchen');
  await expect(visitor).toHaveTitle('Test Kitchen');
  expect(await cssVar(visitor, '--accent')).toBe(accent);
  await visitor.close();
});

test("colours that can't be read are refused", async ({ page }) => {
  await openAs(page, 'admin', '#/admin');
  await page.getByText('Customise colours').click();
  const bg = await page.locator('input[name="light:bg"]').inputValue();
  await page.locator('input[name="light:ink"]').fill(bg);
  await expect(page.locator('#look-contrast')).toContainText('Too low to save');
  await page.getByRole('button', { name: 'Save appearance' }).click();
  await expect(page.locator('#msg-look .form-error')).toBeVisible();
  await page.getByRole('button', { name: /^Reset to/ }).click();
  await expect(page.locator('#look-contrast')).toBeEmpty();
});

test('a new user has to choose their own password', async ({ page }) => {
  await openAs(page, 'admin', '#/admin');
  await page.getByLabel('User name').fill('sam');
  await page.getByLabel('Password', { exact: true }).fill('Temporary-pass-1');
  await page.getByRole('button', { name: 'Add user' }).click();
  await expect(page.locator('.user', { hasText: 'sam' })).toContainText('temporary password');
  await page.getByRole('button', { name: 'Sign out' }).click();

  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await page.goto('/#/import');
  await signIn(page, 'sam', 'Temporary-pass-1');
  await expect(page.getByRole('heading', { name: 'Choose your own password' })).toBeVisible();
  await page.getByLabel('Password from your admin').fill('Temporary-pass-1');
  await page.getByLabel('New password', { exact: true }).fill('Chosen-by-sam-1');
  await page.getByLabel('Repeat new password').fill('Chosen-by-sam-1');
  await page.getByRole('button', { name: 'Set password' }).click();
  await expect(page.getByRole('heading', { name: 'Add a recipe' })).toBeVisible();
});

test('the API key is never put back on the page', async ({ page }) => {
  await openAs(page, 'admin', '#/admin');
  const key = 'sk-ant-api03-' + 'x'.repeat(40) + 'WXYZ';
  await page.getByLabel('Add a key').fill(key);
  await page.getByRole('button', { name: 'Save key' }).click();
  await expect(page.locator('.key-status')).toContainText('ending in …WXYZ');
  await expect(page.getByLabel('Replace the key')).toHaveValue('');
  expect(await page.content()).not.toContain(key);
});
