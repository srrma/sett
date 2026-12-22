import { expect, test, type Page } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const OWNER = { name: 'Owner', email: 'owner@home.lan', password: 'a-long-owner-password' };

async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Password').fill(OWNER.password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/$/);
}

test('first run creates the owner account', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/setup/);
  await page.getByRole('button', { name: 'Get started' }).click();
  // The machine check never blocks: a warning has a fix line.
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Your name').fill(OWNER.name);
  await page.getByLabel('Email address').fill(OWNER.email);
  await page.locator('input[type=password]').first().fill(OWNER.password);
  await page.locator('input[type=password]').nth(1).fill(OWNER.password);
  await page.getByRole('button', { name: 'Create account and continue' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('main').getByText('Overview', { exact: true })).toBeVisible();
  await expect(page.locator('h1')).toBeVisible();
});

test('signs in and moves between pages', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Game servers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Game servers' })).toBeVisible();
  await page.getByRole('link', { name: 'Machines', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Machines' })).toBeVisible();
});

test('the command palette searches and goes there', async ({ page }) => {
  await signIn(page);
  await page.keyboard.press('Control+K');
  const box = page.getByLabel('Search commands');
  await expect(box).toBeVisible();
  await box.fill('monit');
  await page.getByRole('button', { name: 'Monitors', exact: true }).click();
  await expect(page).toHaveURL(/\/monitors/);
});

test('advanced details are a view switch', async ({ page }) => {
  await signIn(page);
  await page.goto('/settings');
  const toggle = page.getByLabel('Show advanced details');
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await page.goto('/apps');
  await expect(page.getByRole('columnheader', { name: 'Version' })).toBeVisible();
  await page.goto('/settings');
  await page.getByLabel('Show advanced details').uncheck();
  await page.goto('/apps');
  await expect(page.getByRole('columnheader', { name: 'Version' })).toHaveCount(0);
});

test('a phone gets the bottom bar', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page);
  await expect(page.locator('.hearth-mobile-nav')).toBeVisible();
  await page.getByRole('link', { name: 'Games' }).last().click();
  await expect(page.getByRole('heading', { name: 'Game servers' })).toBeVisible();
});
