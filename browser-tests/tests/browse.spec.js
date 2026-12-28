import { test, expect, openAs } from './site.js';

test('a visitor finds a recipe, scales it and ticks things off', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Search recipes').fill('oregano');
  await page.getByRole('link', { name: /Garlic Tomato Spaghetti/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Garlic Tomato Spaghetti');
  await expect(page.getByRole('img', { name: 'Garlic Tomato Spaghetti' })).toHaveJSProperty('naturalWidth', 1200);

  const oil = page.locator('.ing', { hasText: 'olive oil' });
  await oil.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'More servings' }).click();
  await page.getByRole('button', { name: 'Metric' }).click();
  await expect(page.getByRole('button', { name: 'Metric' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.ing', { hasText: 'spaghetti' })).toContainText('500 g');
  await expect(oil.getByRole('checkbox')).toBeChecked(); // kept when the list is redrawn

  await page.getByRole('button', { name: 'Mark step 1 done' }).click();
  await expect(page.locator('.step').first()).toHaveClass(/done/);
  await expect(page.getByRole('link', { name: 'Edit recipe' })).toHaveCount(0);
});

test('the colour scheme button works and is remembered', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const light = await background();
  const toggle = page.getByRole('button', { name: /^Colour scheme/ });
  await toggle.click(); // system -> light
  await toggle.click(); // light -> dark
  await expect.poll(background).not.toBe(light);
  const dark = await background();
  await page.reload();
  await expect(toggle).toHaveAccessibleName(/^Colour scheme: Dark/);
  expect(await background()).toBe(dark);
});

test('a photo whose file is missing is taken off the page', async ({ page, site }) => {
  await site.writeRecipe('soup', { title: 'Soup', image: 'photos/gone.jpg', steps: ['Boil.'] });
  await page.goto('/#/r/soup');
  await expect(page.getByRole('heading', { name: 'Soup' })).toBeVisible();
  await expect(page.locator('img.photo')).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 360, height: 740 } });

  test('no page is wider than the screen', async ({ page }) => {
    await openAs(page, 'admin');
    for (const [hash, heading] of [['#/', 'Nammet Recipes'], ['#/r/example-recipe', 'Garlic Tomato Spaghetti'],
      ['#/import', 'From a file'], ['#/edit/example-recipe', 'Preview'], ['#/admin', 'Users']]) {
      await page.goto('/' + hash);
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
      const extra = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(extra, `${hash} scrolls sideways`).toBe(0);
    }
  });
});
