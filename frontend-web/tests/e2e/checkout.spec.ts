import { expect, test, type Page } from '@playwright/test';
import { API_BASE, dbQuery, newCustomer, signIn, type Customer } from './support/customer';

/**
 * Checkout driven the way a buyer does it: a dish into the tray, a new address from the checkout page, a cash order placed
 * with the button. The money and the rules behind it have their own checks (backend/scripts); this is that the page works.
 */
const DISH = '1e24a3f6-9043-4710-959a-afda9ccfe65a'; // E2E Test Kitchen's (prisma/seed-e2e.ts)

async function buyerWithDish(page: Page): Promise<Customer> {
  const buyer = await newCustomer();
  const headers = { Authorization: `Bearer ${buyer.jwt}` };
  const old = await page.request.post(`${API_BASE}/users/me/addresses`, {
    headers,
    data: { label: 'Home', addressLine1: '1 Old Street', area: 'DHA Phase 5', city: 'Karachi', latitude: 24.8145, longitude: 67.0345, isDefault: true },
  });
  expect(old.status()).toBe(201);
  // The area the buyer shops in, as the area picker keeps it.
  const areas = (await (await page.request.get(`${API_BASE}/communities`)).json()).data as Array<{ city: string; name: string }>;
  const area = areas.find((a) => a.city === 'Karachi' && a.name.includes('DHA')) ?? areas.find((a) => a.city === 'Karachi');
  expect(area, 'the seed has an area in Karachi').toBeTruthy();
  await signIn(page, buyer);
  await page.addInitScript((selectedCommunity) => {
    localStorage.setItem('nuray-buyer-community', JSON.stringify({ state: { selectedCommunity }, version: 0 }));
  }, area);
  await page.goto(`/products/${DISH}`);
  const added = page.waitForResponse((r) => r.url().includes('/cart/items') && r.request().method() === 'POST');
  await page.getByRole('button', { name: /Add to (cart|bag|tray)/i }).first().click();
  expect((await added).ok()).toBe(true);
  return buyer;
}

test('a buyer adds an address at checkout and places a cash order to it', async ({ page }) => {
  const buyer = await buyerWithDish(page);
  await page.goto('/checkout');
  await expect(page.getByTestId('arrival-time')).toContainText(/Arrives/);

  await page.getByRole('link', { name: /Add address|Add new/i }).first().click();
  await expect(page).toHaveURL(/\/profile\/addresses/);
  // The map opens on the buyer's own area, with one location button and no pin until they place it.
  await expect(page.getByLabel(/City/).or(page.locator('input[list="address-cities"]')).first()).toHaveValue('Karachi');
  await expect(page.getByRole('button', { name: /my (current )?location/i })).toHaveCount(1);
  const map = page.locator('.leaflet-container');
  await expect(map).toBeVisible();
  await expect(page.locator('.leaflet-marker-icon')).toHaveCount(0);
  // The map's answer about the pin comes late, after the street is typed: it must not replace what was typed.
  let answer = () => {};
  const typed = new Promise<void>((resolve) => (answer = resolve));
  await page.route(/geocode/, async (route) => {
    await typed;
    await route.fulfill({ json: { address: { road: 'Map Street', suburb: 'DHA Phase 6', city: 'Karachi', postcode: '75500' } } });
  });
  const answered = page.waitForResponse(/geocode/);
  await map.click();
  await expect(page.locator('.leaflet-marker-icon')).toHaveCount(1);
  await page.locator('form input[required]').nth(2).fill('77 New Street');
  answer();
  await answered;
  await expect(page.locator('form input[required]').nth(1)).toHaveValue('DHA Phase 6');
  await page.locator('form button[type="submit"]').click();

  // Back at checkout with the new address chosen, not the default one.
  await expect(page).toHaveURL(/\/checkout\?address=/);
  await expect(page.getByRole('radio', { name: /77 New Street/ })).toBeChecked();

  await page.getByRole('radio', { name: /Cash on delivery/i }).check();
  await page.getByRole('button', { name: /Place order/i }).filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?placed=1/, { timeout: 15_000 });
  const orderId = page.url().match(/orders\/([0-9a-f-]+)/)![1];
  expect(dbQuery(`SELECT payment_method, delivery_address_snapshot->>'addressLine1' FROM orders WHERE id = '${orderId}' AND customer_id = '${buyer.id}'`)).toBe('cod|77 New Street');
});

test('the keyboard stays inside an open window and goes back to what opened it', async ({ page }) => {
  await buyerWithDish(page);
  await page.goto('/cart');
  const clear = page.getByRole('button', { name: /Clear tray/i }).first();
  await clear.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const inside = () => dialog.evaluate((el) => el.contains(document.activeElement) && el !== document.activeElement);
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    expect(await inside(), `after Tab ${i + 1}`).toBe(true);
  }
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Shift+Tab');
    expect(await inside(), `after Shift+Tab ${i + 1}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(clear).toBeFocused();
});
