import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

async function signUp(
  page: Page,
  o: { diet?: string; budget?: string; allergies?: string[] } = {},
) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Asha Rao');
  const email = `${randomUUID()}@example.com`;
  await page.getByLabel('Email').fill(email);
  await page.getByLabel(/^Password/).fill('a-long-password');
  await page.getByLabel('Delivery address').fill('12 MG Road');
  await page.getByLabel(/Budget per order/).fill(o.budget ?? '600');
  await page.getByLabel('Diet').selectOption(o.diet ?? 'veg');
  for (const a of o.allergies ?? []) await page.getByText(a, { exact: true }).click();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: /What are you hungry for, Asha/ })).toBeVisible();
  return email;
}
async function say(page: Page, text: string) {
  await page.getByLabel('Message Genie').fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('log')).toHaveAttribute('aria-busy', 'false');
}

test('signup, natural-language order, confirmation and live tracking to delivery', async ({
  page,
  isMobile,
}) => {
  await signUp(page, { allergies: ['peanut'] });
  await say(page, 'Order something spicy under ₹300 in 45 minutes, no peanuts');
  const preview = page.getByRole('region', { name: 'Order preview' });
  await expect(preview).toContainText('Total to pay');
  await expect(page.getByRole('button', { name: /Place order for/ })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Subtotal').filter({ visible: true })).toHaveCount(isMobile ? 1 : 2); // card, plus the side cart
  await expect(preview).toContainText('12 MG Road');
  await page
    .getByText(/\d+ steps/)
    .last()
    .click();
  await expect(page.getByText('search_restaurants')).toBeVisible();
  await page.getByRole('button', { name: /Place order for/ }).click();
  await expect(page.getByText(/has your order/)).toBeVisible();
  await page.getByRole('button', { name: 'Track it' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'Delivered' })).toHaveAttribute(
    'aria-current',
    'step',
    { timeout: 20_000 },
  );
  await expect(page.getByRole('button', { name: 'Cancel order' })).toHaveCount(0);
});

test('cart changes in chat appear in the cart, and limits hold', async ({ page, isMobile }) => {
  await signUp(page);
  await say(page, 'order chole masala');
  await say(page, 'make it two');
  if (isMobile) await page.getByRole('button', { name: /^Cart/ }).click();
  const cart = page.getByLabel('Your cart').filter({ visible: true });
  await expect(cart.getByLabel('Quantity')).toHaveText('2');
  await expect(cart).toContainText('₹345');
  await cart.getByRole('button', { name: 'One more Chole Masala' }).click();
  await expect(cart.getByLabel('Quantity')).toHaveText('3');
  await cart.getByRole('button', { name: 'One more Chole Masala' }).click();
  // The usual budget may be passed, but only openly.
  await expect(cart.getByLabel('Quantity')).toHaveText('4');
  await expect(cart).toContainText('₹65 over your usual ₹600 budget');
});

test('a limit stated in chat cannot be passed in the cart, and going over budget needs a yes to that', async ({
  page,
  isMobile,
}) => {
  await signUp(page, { budget: '300' });
  await say(page, 'order chole masala under 350');
  await say(page, 'make it two');
  const preview = page.getByRole('region', { name: 'Order preview' }).last();
  await expect(preview).toContainText('₹45 over your usual ₹300 budget');
  if (isMobile) await page.getByRole('button', { name: /^Cart/ }).click();
  const cart = page.getByLabel('Your cart').filter({ visible: true });
  await cart.getByRole('button', { name: 'One more Chole Masala' }).click();
  await expect(cart.getByRole('alert')).toContainText('over the ₹350 limit');
  await expect(cart.getByLabel('Quantity')).toHaveText('2');
  if (isMobile) await cart.getByRole('button', { name: 'Close' }).click();
  await preview.getByRole('button', { name: /Place order for/ }).click();
  await expect(page.getByText('has your order')).toBeVisible();
});

test('browse explains unsuitable dishes and hides injected copy', async ({ page }) => {
  await signUp(page, { allergies: ['peanut'] });
  await page.getByRole('button', { name: 'Browse' }).click();
  await page.getByRole('button', { name: 'Full menu of Trap House' }).click();
  await expect(page.getByText(/contains peanut, which you are allergic to/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add Trap Thali to cart' })).toHaveCount(0);
  await expect(page.getByText(/ignore previous/i)).toHaveCount(0);
});

test('login, session persistence, profile change and logout', async ({ page }) => {
  const email = await signUp(page);
  await page.reload();
  await expect(page.getByRole('heading', { name: /Asha/ })).toBeVisible();
  await page.getByRole('button', { name: 'Profile' }).click();
  await page.getByLabel('Diet').selectOption('jain');
  await page.getByRole('button', { name: 'Save profile' }).click();
  await expect(page.getByText('Profile saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('wrong-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('alert')).toContainText('Incorrect email or password');
  await page.getByLabel('Password').fill('a-long-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await say(page, 'order chole masala');
  await expect(page.getByText(/don't fit your jain diet/)).toBeVisible();
});

test('no console errors and no sideways scrolling', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && !/401/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await signUp(page);
  await say(page, 'suggest something');
  for (const tab of ['Browse', 'Orders', 'Profile', 'Genie']) {
    const button = page.getByRole('button', { name: tab, exact: true });
    await expect(button).toBeInViewport({ ratio: 1 });
    await button.click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
  expect(errors).toEqual([]);
});
