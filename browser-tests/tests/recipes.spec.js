// Signing in, importing, writing, editing and deleting recipes

import { test, expect, openAs, signIn, PASSWORD } from './site.js';

const soup = { title: 'Pea soup', servings: 2, ingredients: [{ amount: 500, unit: 'g', name: 'peas' }], steps: ['Simmer.'] };
const jsonFile = (name, recipe) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(recipe)) });

test('signing in and out', async ({ page }) => {
  await page.goto('/#/import');
  await signIn(page, 'importer', 'Wrong-password-1');
  await expect(page.getByRole('alert')).not.toBeEmpty();
  await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
  await signIn(page, 'importer', PASSWORD);
  await expect(page.getByRole('heading', { name: 'Add a recipe' })).toBeVisible(); // the page asked for
  await page.goto('/#/admin');
  await expect(page.getByText('This page is for admins.')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add recipe' })).toHaveCount(0);
});

test('importing a recipe file, and replacing one with the same name', async ({ page, site }) => {
  await openAs(page, 'importer', '#/import');
  const importFile = async (recipe) => {
    await page.getByLabel('Recipe file').setInputFiles(jsonFile('soup.json', recipe));
    await page.getByRole('button', { name: 'Import file' }).click();
    await expect(page.locator('#preview')).toContainText(recipe.title);
    await page.getByLabel('File name').fill('pea-soup');
    await page.getByRole('button', { name: 'Save recipe' }).click();
  };
  await importFile(soup);
  await expect(page).toHaveURL(/#\/r\/pea-soup$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pea soup');

  await page.goto('/#/import');
  await importFile({ ...soup, title: 'Better pea soup' });
  await expect(page.locator('#save-status')).toContainText('already exists');
  expect((await site.recipe('pea-soup')).title).toBe('Pea soup');
  await page.getByRole('button', { name: 'replace the existing recipe' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Better pea soup');
});

test('writing a recipe in the form', async ({ page, site }) => {
  await openAs(page, 'importer', '#/import');
  await page.getByRole('button', { name: 'Start a recipe' }).click();
  await expect(page.getByLabel('Title')).toBeFocused();
  await page.keyboard.type('Crème Brûlée');
  await expect(page.getByLabel('File name')).toHaveValue('creme-brulee');

  await page.getByLabel('Amount').fill('1/2');
  await page.getByLabel('Unit').fill('cup');
  await page.getByLabel('Ingredient', { exact: true }).fill('sugar');
  await page.getByRole('button', { name: 'Add step' }).click();
  await expect(page.getByLabel('Instruction')).toBeFocused();
  await page.keyboard.type('Bake.');
  await page.getByLabel('Timer (minutes)').fill('40');
  await page.getByRole('button', { name: 'Add step' }).click();
  await page.keyboard.type('Whisk.');
  await page.getByRole('button', { name: 'Move step 2 up' }).click();
  await expect(page.locator('#preview')).toContainText('½ cup');

  await page.getByRole('button', { name: 'JSON' }).click();
  await expect(page.locator('#imp-json')).toHaveValue(/"timer": 2400/);
  await page.getByRole('button', { name: 'Save recipe' }).click();
  await expect(page).toHaveURL(/#\/r\/creme-brulee$/);
  expect(await site.recipe('creme-brulee')).toEqual({
    title: 'Crème Brûlée',
    ingredients: [{ amount: '1/2', unit: 'cup', name: 'sugar' }],
    steps: ['Whisk.', { text: 'Bake.', timer: 2400 }]
  });
});

test("editing asks before losing changes, and won't silently overwrite someone else's", async ({ page, site }) => {
  await site.writeRecipe('soup', soup);
  await openAs(page, 'importer', '#/r/soup');
  await page.getByRole('link', { name: 'Edit recipe' }).click();
  await page.getByLabel('Title').fill('My soup');

  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel('Title')).toHaveValue('My soup');

  await site.writeRecipe('soup', { ...soup, title: 'Their soup' });
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('button', { name: 'load the saved version', exact: true })).toBeVisible();
  expect((await site.recipe('soup')).title).toBe('Their soup');
  await page.getByRole('button', { name: 'save yours over it' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My soup');
  expect((await site.recipe('soup')).title).toBe('My soup');
  await expect(page.getByRole('button', { name: 'Delete recipe' })).toHaveCount(0);
});

test('an importer has no delete button; an admin deletes after confirming', async ({ page, site }) => {
  await site.writeRecipe('soup', soup);
  await openAs(page, 'importer', '#/edit/soup');
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete recipe' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();

  await page.goto('/#/edit/soup');
  await signIn(page, 'admin', PASSWORD);
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'Delete recipe' }).click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(await site.hasRecipe('soup')).toBe(true);
  await page.getByRole('button', { name: 'Delete recipe' }).click();
  await dialog.getByRole('button', { name: 'Delete recipe' }).click();
  await expect(page.getByText('1 recipe', { exact: true })).toBeVisible();
  expect(await site.hasRecipe('soup')).toBe(false);
});
