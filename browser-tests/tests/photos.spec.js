// The photo editor, and importing several photos as one recipe

import fs from 'node:fs/promises';
import { test, expect, openAs, signIn, PASSWORD, PHOTO } from './site.js';

const jpeg = await fs.readFile(PHOTO);
const photo = (name) => ({ name, mimeType: 'image/jpeg', buffer: jpeg });

// What a button that opens the file chooser is given
async function choose(page, button, files) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: button }).click();
  await (await chooser).setFiles(files);
}

test('cropping, saving and removing a photo', async ({ page, site }) => {
  await site.writeRecipe('soup', { title: 'Soup', steps: ['Boil.'] });
  await openAs(page, 'importer', '#/r/soup');
  const hero = page.getByRole('img', { name: 'Soup' });
  const dialog = page.getByRole('dialog', { name: 'Adjust photo' });

  await choose(page, 'Add photo', photo('soup.jpg'));
  await expect(dialog.getByRole('application')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(hero).toHaveCount(0);

  await choose(page, 'Add photo', photo('soup.jpg'));
  await dialog.getByRole('slider', { name: 'Zoom' }).fill('2');
  await dialog.getByRole('button', { name: 'Use photo' }).click();
  await expect(hero).toHaveJSProperty('naturalWidth', 600); // half of the 1200x800 original
  await expect(hero).toHaveJSProperty('naturalHeight', 400);
  expect((await site.recipe('soup')).image).toMatch(/^photos\/soup-[0-9a-f]+\.jpg$/);

  await page.getByRole('button', { name: 'Remove photo' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove photo' }).click();
  await expect(hero).toHaveCount(0);
  expect(await site.photos()).toEqual(['example-recipe.jpg']);
});

test('dragging moves the photo in its frame', async ({ page }) => {
  await openAs(page, 'importer', '#/r/example-recipe');
  await choose(page, 'Change photo', photo('new.jpg'));
  const frame = page.getByRole('dialog').getByRole('application');
  await page.getByRole('slider', { name: 'Zoom' }).fill('3');
  const picture = () => frame.locator('canvas').evaluate((c) => c.toDataURL());
  const before = await picture();
  const box = await frame.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 4 });
  await page.mouse.up();
  await expect.poll(picture).not.toBe(before);
});

test.describe('several photos of one recipe', () => {
  const names = (page) => page.locator('.page-name');

  test('are listed, put in order and sent together', async ({ page }) => {
    let sent;
    await page.route('**/api/import', (route) => {
      sent = [...route.request().postDataBuffer().toString('latin1').matchAll(/filename="([^"]+)"/g)].map((m) => m[1]);
      return route.fulfill({ json: { slug: 'stew', method: 'photo', recipe: { title: 'Stew', steps: ['Cook.'] }, errors: [], warnings: [] } });
    });
    await openAs(page, 'importer', '#/import');
    await page.getByLabel('Recipe file').setInputFiles([photo('two.jpg'), photo('one.jpg')]);
    await expect(page.getByRole('button', { name: 'Add another photo' })).toBeFocused();
    await choose(page, 'Add another photo', photo('extra.jpg'));
    await expect(names(page)).toHaveText(['two.jpg', 'one.jpg', 'extra.jpg']);

    await page.getByRole('button', { name: 'Move photo 2 up' }).click();
    await expect(page.getByRole('button', { name: 'Move photo 1 down' })).toBeFocused();
    await page.getByRole('button', { name: 'Remove photo 3' }).click();
    await expect(names(page)).toHaveText(['one.jpg', 'two.jpg']);

    await page.getByRole('button', { name: 'Import 2 photos' }).click();
    await expect(page.locator('#preview')).toContainText('Stew');
    expect(sent).toEqual(['one.jpg', 'two.jpg']);
    await page.getByRole('button', { name: 'Start over' }).click();
    await expect(page.getByLabel('Recipe file')).toBeVisible();
    await expect(names(page)).toHaveCount(0); // they were imported, so they're gone
  });

  test('stop at six, and are kept by a failed import or another kind of import', async ({ page }) => {
    await openAs(page, 'importer', '#/import');
    await page.getByLabel('Recipe file').setInputFiles([1, 2, 3, 4, 5, 6, 7].map((n) => photo(`${n}.jpg`)));
    await expect(names(page)).toHaveCount(6);
    await expect(page.locator('#imp-status')).toContainText("one wasn't added");
    await expect(page.getByRole('button', { name: 'Add another photo' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Import 6 photos' })).toBeFocused();

    await page.getByRole('button', { name: 'Import 6 photos' }).click(); // there's no API key
    await expect(page.locator('#imp-status')).toContainText('API key');
    await expect(names(page)).toHaveCount(6);

    await page.getByLabel('Recipe text').fill('{ "title": "Toast", "steps": ["Toast it."] }');
    await page.getByRole('button', { name: 'Import text' }).click();
    await expect(page.locator('#preview')).toContainText('Toast');
    await page.getByRole('button', { name: 'Start over' }).click();
    await expect(names(page)).toHaveCount(6);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('link', { name: 'Sign in' }).click(); // the same page, not reloaded
    await signIn(page, 'importer', PASSWORD);
    await expect(page.getByLabel('Recipe file')).toBeVisible();
    await expect(names(page)).toHaveCount(0);
  });

  test("can't be mixed with other files", async ({ page }) => {
    await openAs(page, 'importer', '#/import');
    await page.getByLabel('Recipe file').setInputFiles([photo('one.jpg'), { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('soup') }]);
    await expect(page.locator('#imp-status')).toContainText('Only photos can be imported together');
    await expect(names(page)).toHaveCount(0);
  });
});
