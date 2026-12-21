import { expect, test, type Page } from '@playwright/test';
import { loginAndNavigate, TEST_ADMIN, TEST_ARTISAN, TEST_CLIENT, TEST_OWNER } from './helpers';

test.use({ viewport: { width: 320, height: 720 }, reducedMotion: 'reduce' });

async function checkWidth(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

for (const [persona, user, start, destination, title] of [
  ['customer', TEST_CLIENT, '/dashboard', 'Payments', 'Payments'],
  ['provider', TEST_ARTISAN, '/artisan/dashboard', 'Workspace', 'Today’s workspace'],
  ['owner', TEST_OWNER, '/owner/dashboard', 'Payment settings', 'Payment settings'],
] as const) {
  test(`${persona} can navigate and log out by keyboard on a narrow screen`, async ({ context, page }) => {
    await loginAndNavigate(context, page, user, start);
    const nav = page.getByRole('navigation', { name: persona + ' navigation' });
    await expect(nav.getByRole('link', { name: 'Log out' })).toBeVisible();
    await checkWidth(page);
    await nav.getByRole('link').first().focus();
    await page.keyboard.press('Tab');
    await expect(nav.getByRole('link', { name: destination, exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await checkWidth(page);
    const logout = nav.getByRole('link', { name: 'Log out' });
    await expect(logout).toBeVisible();
    await logout.press('Enter');
    await expect(page).toHaveURL('/');
    await page.goto(start);
    await expect(page).toHaveURL(/\/auth\/login/);
  });
}

test('operator can cancel a decision and resume at its trigger with the keyboard', async ({ context, page }) => {
  await page.route('**/api/operator/cases', route => route.fulfill({ json: { actions: true, bookings: [], mode: 'sandbox' } }));
  await page.route('**/api/admin/artisan-verifications?*', route => route.fulfill({ json: {
    verifications: route.request().url().endsWith('pending') ? [{ id: 'request-1', artisan_id: 'provider-1', artisans: { business_name: 'Test provider' } }] : [],
  } }));
  await page.route('**/api/admin/automation-rules', route => route.fulfill({ json: { rules: [] } }));
  await loginAndNavigate(context, page, TEST_ADMIN, '/admin/dashboard');
  const approve = page.getByRole('button', { name: 'Approve', exact: true });
  await approve.press('Enter');
  await expect(page.getByRole('heading', { name: 'Approve provider' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('textbox', { name: 'Reason or support case' })).toBeFocused();
  await checkWidth(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');
  await expect(approve).toBeFocused();
  await expect(page.getByRole('button', { name: 'Confirm decision' })).toHaveCount(0);
});
