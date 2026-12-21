import { expect, test } from '@playwright/test';
import { TEST_ARTISAN } from './helpers';

test('signed-out provider reaches onboarding after OTP and loses workspace access on logout', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'List your business' }).click();
  await expect(page).toHaveURL(/\/auth\/login\?redirect=/);
  await page.getByLabel('Phone number').fill(TEST_ARTISAN.phone);
  await page.getByRole('button', { name: 'Send OTP' }).click();
  await page.getByLabel('OTP code').fill(TEST_ARTISAN.otp);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/artisan\/onboarding$/);
  await expect(page.getByLabel('Business name')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Business name')).toBeVisible();
  await page.goto('/logout');
  await expect(page).toHaveURL(/^https?:\/\/[^/]+\/$/);
  await page.goto('/artisan/workspace');
  await expect(page).toHaveURL(/\/auth\/login\?redirect=/);
});
