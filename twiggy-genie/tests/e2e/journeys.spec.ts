import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

async function signUp(
  page: Page,
  o: { diet?: string; budget?: string; allergies?: string[]; name?: string } = {},
) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill(o.name ?? 'Asha Rao');
  const email = `${randomUUID()}@example.com`;
  await page.getByLabel('Email').fill(email);
  await page.getByLabel(/^Password/).fill('a-long-password');
  await page.getByLabel('Delivery address').fill('12 MG Road');
  await page.getByLabel(/Budget per order/).fill(o.budget ?? '600');
  await page.getByLabel('Diet').selectOption(o.diet ?? 'veg');
  for (const a of o.allergies ?? []) await page.getByText(a, { exact: true }).click();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: /What are you hungry for/ })).toBeVisible();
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

test('two people order together and only the host can place it', async ({ browser, isMobile }) => {
  const host = await (await browser.newContext()).newPage();
  const guest = await (await browser.newContext()).newPage();
  await Promise.all([
    signUp(host, { diet: 'veg' }),
    signUp(guest, { diet: 'nonveg', name: 'Ravi Shah' }),
  ]);
  const openCart = async (p: Page) => {
    if (isMobile) await p.getByRole('button', { name: /^Cart/ }).click();
    return p.getByLabel('Your cart').filter({ visible: true });
  };
  const closeCart = async (p: Page) => {
    if (isMobile) await p.getByRole('button', { name: 'Close', exact: true }).click();
  };
  await say(host, 'order chole masala');
  const hostCart = await openCart(host);
  await hostCart.getByRole('button', { name: 'Start a group order' }).click();
  const code = (await hostCart.getByText(/^[A-Z2-9]{8}$/).textContent())!.trim();

  let guestCart = await openCart(guest);
  await guestCart.getByLabel('Group code').fill(code);
  await guestCart.getByRole('button', { name: 'Join' }).click();
  await expect(guestCart).toContainText("Asha Rao's group");
  await closeCart(guest);
  await say(guest, 'add a lassi');
  guestCart = await openCart(guest);
  await expect(guestCart).toContainText('Asha Rao will review and place this order');
  await expect(guestCart.getByRole('button', { name: 'One less Chole Masala' })).toBeDisabled();
  await expect(guestCart).not.toContainText('12 MG Road');
  await expect(guestCart).toContainText('Every dish fits the person it is for.');

  // The host sees the new dish without doing anything.
  await expect(hostCart).toContainText('for Ravi Shah', { timeout: 10_000 });
  await closeCart(host);
  // The bill the host was looking at is out of date, so it can no longer be accepted.
  await expect(host.getByText('The cart has changed since this bill.')).toBeVisible();
  await expect(host.getByRole('button', { name: /Place order for/ })).toHaveCount(0);
  await host.getByRole('button', { name: 'See the new bill' }).click();
  await host.getByRole('button', { name: /Place order for/ }).click();
  await expect(host.getByText('has your order')).toBeVisible();
});

test('a spoken request is answered aloud, but still has to be sent by hand', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.said = [];
    w.SpeechRecognition = class {
      onresult: (e: unknown) => void = () => undefined;
      onend: () => void = () => undefined;
      start() {
        this.onresult({ results: [[{ transcript: 'order chole masala' }]] });
        this.onend();
      }
      stop() {}
    };
    w.SpeechSynthesisUtterance = class {
      lang = '';
      constructor(readonly text: string) {}
    };
    Object.defineProperty(window, 'speechSynthesis', {
      value: { cancel() {}, speak: (u: { text: string }) => (w.said as string[]).push(u.text) },
    });
  });
  await signUp(page);
  await page.getByRole('button', { name: 'Speak' }).click();
  await expect(page.getByLabel('Message Genie')).toHaveValue('order chole masala');
  const said = () => page.evaluate(() => (window as unknown as { said: string[] }).said);
  expect(await said()).toEqual([]);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect.poll(said).toHaveLength(1);
  expect((await said())[0]).toContain('Chole Masala');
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
