import { chromium, devices } from '@playwright/test';
const base = 'http://127.0.0.1:4180',
  out = process.argv[2]!;
const b = await chromium.launch();
await Promise.all(
  (['desktop', 'mobile'] as const).map(async (kind) => {
    const p = await (
      await b.newContext(
        kind === 'mobile' ? devices['Pixel 7'] : { viewport: { width: 1360, height: 860 } },
      )
    ).newPage();
    p.setDefaultTimeout(8000);
    p.on('pageerror', (e) => console.log(kind, 'PAGEERROR', e.message.slice(0, 400)));
    p.on(
      'response',
      (r) => r.status() >= 400 && console.log(kind, r.status(), r.request().method(), r.url()),
    );
    const shot = (n: string) => p.screenshot({ path: `${out}/${kind}-${n}.png` });
    try {
      await p.goto(base);
      await shot('auth');
      await p.getByRole('button', { name: 'Create an account' }).click();
      await p.getByLabel('Name', { exact: true }).fill('Asha Rao');
      await p.getByLabel('Email').fill(`${crypto.randomUUID()}@example.com`);
      await p.getByLabel(/^Password/).fill('a-long-password');
      await p.getByLabel('Delivery address').fill('12 MG Road');
      await shot('signup');
      await p.getByRole('button', { name: 'Create account' }).click();
      await p.getByRole('heading', { name: /hungry for, Asha/ }).waitFor();
      await shot('home');
      const say = async (t: string) => {
        await p.getByLabel('Message Genie').fill(t);
        await p.getByRole('button', { name: 'Send', exact: true }).click();
        await p.locator('[role=log][aria-busy=false]').waitFor();
        await p.waitForTimeout(150);
      };
      await say('suggest something spicy under 300');
      await shot('options');
      await say('order chole masala');
      await shot('preview');
      await p.getByRole('button', { name: /Place order for/ }).click();
      await p.getByText(/has your order/).waitFor();
      await shot('placed');
      await p.getByRole('button', { name: 'Browse' }).click();
      await p.getByText(/fit your diet/).waitFor();
      await shot('browse');
      await p.getByRole('button', { name: 'Orders' }).click();
      await p.getByText('Accepted').waitFor();
      await shot('orders');
      await p.getByRole('button', { name: 'Profile' }).click();
      await shot('profile');
    } catch (e) {
      console.log(kind, String(e).slice(0, 300));
      await shot('fail');
    }
  }),
);
await b.close();
