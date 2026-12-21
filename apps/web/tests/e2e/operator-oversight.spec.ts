import { test, expect } from '@playwright/test';
import { loginAs, TEST_ADMIN, TEST_CLIENT } from './helpers';

test('operator checks all four states and local mode blocks financial actions', async ({ context, page }) => {
  await loginAs(context, TEST_ADMIN);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/admin/dashboard');
  await expect(page.getByRole('heading', { name: 'Booking oversight' })).toBeVisible();
  await expect(page.getByText(/Read-only view/)).toBeVisible();
  const response = await context.request.get('/api/operator/cases');
  expect(response.status()).toBe(200);
  const records = await response.json();
  expect(records.actions).toBe(false);
  for (const booking of records.bookings) {
    for (const state of ['booking_state','payment_state','fulfillment_state','settlement_state']) {
      expect(booking[state]).toBeTruthy();
    }
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const result = await context.request.post('/api/operator/cases?action=finance', { data: {} });
  expect(result.status()).toBe(403);
});

test('operator oversight checks identity on every read and write', async ({context}) => {
  const cases = '/api/operator/cases';
  expect((await context.request.get(cases)).status()).toBe(401);
  await loginAs(context, TEST_CLIENT);
  expect((await context.request.get(cases)).status()).toBe(403);
  expect((await context.request.post(cases+'?action=command',{ data: {} })).status()).toBe(403);
  expect((await context.request.get('/api/admin/dashboard')).status()).toBe(403);
});
