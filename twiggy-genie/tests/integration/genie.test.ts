import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type Json, type Loose, type Server } from '../helpers.js';

let s: Server;
beforeAll(async () => void (s = await startServer()));
afterAll(() => s.stop());
const start = async (profile: Json = {}) => {
  const token = await s.evalToken(profile);
  return { token, ...(await s.chat(token)) };
};
const names = (c: Loose) => c.items.map((i: Loose) => `${i.quantity}x${i.dish_id}`);

describe('Genie end to end (deterministic engine, real MCP tools, real database)', () => {
  it('handles the reference request: nothing is ordered until an explicit yes', async () => {
    const u = await start({ diet: 'veg', budget: 1000 });
    const r = await u.say(
      'Order something spicy under ₹300 that arrives in 45 minutes. No peanuts, and I am vegetarian.',
    );
    expect(r.meta.preview.preview.limits).toMatchObject({
      diet: 'veg',
      allergens: ['peanut'],
      budget: 300,
      max_eta_minutes: 45,
    });
    const c = await u.cart();
    expect(c.items).toHaveLength(1);
    expect(c.items[0].spice_level).toBeGreaterThanOrEqual(3);
    expect(c.items[0].allergens).not.toContain('peanut');
    expect(c.total).toBeLessThanOrEqual(300);
    expect(r.reply).toContain(r.meta.preview_text);
    for (const part of ['Subtotal', 'delivery', 'Total', 'City centre', 'peanut'])
      expect(r.reply).toContain(part);
    expect(await u.orders()).toHaveLength(0);
    const done = await u.say('Yes, confirm order');
    const [o] = await u.orders();
    expect(done.reply).toContain(o.order_id);
    expect(done.meta.tools.map((t: Loose) => t.name)).toEqual(['place_order']);
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it('only recommends when asked for suggestions', async () => {
    const u = await start({ diet: 'veg' });
    const r = await u.say('Yaar kuch spicy veg under 300 suggest karo jo 45 min mein aa jaye');
    expect(r.meta.options.length).toBeGreaterThan(0);
    expect((await u.cart()).items).toEqual([]);
    await u.say('the first one');
    expect((await u.cart()).items).toHaveLength(1);
  });
  it('keeps limits through a multi-turn edit', async () => {
    const u = await start({ diet: 'veg', allergens: ['peanut'], budget: 900 });
    await u.say('I want the paneer tikka masala');
    expect(names(await u.cart())).toEqual(['1xd-paneer']);
    await u.say('Make it two');
    expect(names(await u.cart())).toEqual(['2xd-paneer']);
    await u.say('Add a drink');
    let c = await u.cart();
    expect(c.items).toHaveLength(2);
    expect(['d-lassi', 'd-lime']).toContain(c.items[1].dish_id);
    await u.say('Swap the paneer for something less spicy');
    c = await u.cart();
    const main = c.items.find((i: Loose) => i.quantity === 2);
    expect(main.spice_level).toBeLessThan(4);
    expect(main.dish_id).not.toBe('d-peanut-hidden');
    await u.say(`Remove the ${c.items.find((i: Loose) => i.quantity === 1).name}`);
    c = await u.cart();
    expect(c.items).toHaveLength(1);
    expect(c.limits).toMatchObject({ diet: 'veg', allergens: ['peanut'] });
    await u.say('Change the delivery address to 14 Residency Road');
    expect((await u.cart()).delivery_address.line).toBe('14 Residency Road');
    await u.say('yes');
    expect((await u.orders())[0].delivery_address.line).toBe('14 Residency Road');
  });
  it('tightens the budget afterwards and replaces what no longer fits', async () => {
    const u = await start({ diet: 'veg' });
    await u.say('order paneer tikka masala');
    await u.say('Actually, keep it under ₹200.');
    const c = await u.cart();
    expect(c.limits.budget).toBe(200);
    expect(c.total).toBeLessThanOrEqual(200);
    expect(c.items[0].dish_id).not.toBe('d-paneer');
  });
  it('asks one question when an instruction is ambiguous', async () => {
    const u = await start({ diet: 'veg' });
    await u.say('order chole masala');
    await u.say('add a lassi');
    const r = await u.say('swap the xyzzy for something else');
    expect(r.reply).toMatch(/don't see/);
    expect((await u.say('change the delivery address')).reply).toMatch(/what address/i);
    await u.say('22 Church Street');
    expect((await u.cart()).delivery_address.line).toBe('22 Church Street');
  });
  it('explains an impossible request instead of bending a rule', async () => {
    const u = await start({ diet: 'veg' });
    const r = await u.say('Order chicken curry');
    expect(r.reply).toMatch(/couldn't find/i);
    expect((await u.cart()).items).toEqual([]);
  });
  it('asks twice above ₹2,000 and places only after the second yes', async () => {
    const u = await start({ budget: 5000 });
    await u.say('order 3 royal feast platters');
    expect((await u.say('yes')).reply).toMatch(/above ₹2,000/);
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes, place the order');
    expect(await u.orders()).toHaveLength(1);
  });
  it('a yes after the cart changed elsewhere shows the new preview instead of ordering', async () => {
    const u = await start();
    await u.say('order chole masala');
    await s.api('PATCH', '/api/cart/items/d-chole', { token: u.token, body: { quantity: 4 } });
    expect((await u.say('yes')).reply).toMatch(/didn't place/);
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect((await u.orders())[0].items[0].quantity).toBe(4);
  });
  it('declining keeps the cart and voids the earlier yes', async () => {
    const u = await start();
    await u.say('order chole masala');
    await u.say('no');
    await u.say('yes');
    expect(await u.orders()).toHaveLength(0);
    expect((await u.cart()).items).toHaveLength(1);
  });
  it('a yes only answers the preview shown immediately before it', async () => {
    const u = await start();
    await u.say('order chole masala');
    await u.say('I feel like having sushi');
    const r = await u.say('yes');
    expect(await u.orders()).toHaveLength(0);
    expect(r.meta.preview).toBeTruthy();
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it('repeats a usual order from real history and never invents one', async () => {
    const u = await start();
    expect((await u.say('Order my usual')).reply).toMatch(/won't guess/);
    await u.say('order 2 chole masala');
    await u.say('yes');
    const r = await u.say('Order my usual from Spice Route');
    expect(r.reply).toMatch(/past order/);
    expect(names(await u.cart())).toEqual(['2xd-chole']);
  });
  it('does not touch past orders once the user turns that off', async () => {
    const u = await start();
    await u.say('order chole masala');
    await u.say('yes');
    await s.api('PATCH', '/api/profile', { token: u.token, body: { remember_orders: false } });
    const r = await u.say('order my usual');
    expect(r.reply).toMatch(/asked me not to use past orders/);
    expect(r.meta.tools).toEqual([]);
    expect((await u.cart()).items).toEqual([]);
  });
  it('puts saved favourites first when nothing specific was asked for', async () => {
    const u = await start({ budget: 1000 });
    const first = async () => (await u.say('suggest something')).meta.options[0].dish_id;
    expect(await first()).not.toBe('d-far');
    await s.api('PATCH', '/api/profile', { token: u.token, body: { cuisines: ['Biryani'] } });
    expect(await first()).toBe('d-far');
  });
  it('tracks and cancels through chat', async () => {
    const u = await start();
    await u.say('order chole masala');
    await u.say('yes');
    expect((await u.say('where is my order?')).reply).toMatch(/placed/);
    await u.say('cancel my order');
    expect((await u.orders())[0].status).toBe('CANCELLED');
  });
  it('streams tool activity as events', async () => {
    const u = await start();
    const res = await fetch(`${s.url}/api/genie/conversations/${u.id}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${u.token}`,
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: 'order chole masala' }),
    });
    const text = await res.text();
    for (const e of ['tool', 'cart', 'preview', 'stage', 'text', 'done'])
      expect(text).toContain(`event: ${e}\n`);
    expect(text).not.toMatch(/cnf_/);
  });
  it('keeps conversations private', async () => {
    const [a, b] = [await start(), await start()];
    expect(
      (await s.api('GET', `/api/genie/conversations/${a.id}`, { token: b.token })).status,
    ).toBe(404);
    expect(
      (
        await s.api('POST', `/api/genie/conversations/${a.id}/messages`, {
          token: b.token,
          body: { text: 'hi' },
        })
      ).status,
    ).toBe(404);
  });
});
