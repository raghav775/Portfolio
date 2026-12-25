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
      budget: 1000,
      max_total: 300,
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
  it.each(['Option 2', '2', 'option 2 please', 'the second one', '#2', 'doosra wala'])(
    'takes %j as the second suggestion, once',
    async (choice) => {
      const u = await start({ budget: 1000 });
      const shown = (await u.say('suggest something under 400')).meta.options;
      await u.say(choice);
      expect(names(await u.cart())).toEqual([`1x${shown[1].dish_id}`]);
    },
  );
  it('takes a quantity together with a choice, and rejects a number that was not offered', async () => {
    const u = await start({ budget: 1000 });
    const shown = (await u.say('suggest chole or lassi')).meta.options;
    expect((await u.say(`option ${shown.length + 1}`)).reply).toMatch(/There (?:are|is) only/);
    expect((await u.cart()).items).toEqual([]);
    await u.say('two of option 1');
    expect(names(await u.cart())).toEqual([`2x${shown[0].dish_id}`]);
  });
  it('does not take a food word in a restaurant name for the dish', async () => {
    await s.pool.query("UPDATE restaurants SET name='Tikka Express 9' WHERE id='r3'");
    const u = await start({ diet: 'veg' });
    const r = await u.say('order a tikka thali');
    expect(r.reply).not.toMatch(/I've added/);
    // The full name still finds the place.
    const named = await u.say('order a plain thali from Tikka Express');
    expect(named.reply).toMatch(/I've added \*\*Plain Thali/);
    await s.pool.query("UPDATE restaurants SET name='Trap House' WHERE id='r3'");
  });
  it('removes only what was named, never another dish', async () => {
    const u = await start({ budget: 1000 });
    await u.say('order chole masala');
    expect((await u.say('remove the dessert')).reply).toMatch(/don't see a dessert/);
    expect(names(await u.cart())).toEqual(['1xd-chole']);
  });
  it('asks before replacing the cart with food from another restaurant', async () => {
    const u = await start({ budget: 1000 });
    await u.say('order chole masala');
    const r = await u.say('order a plain thali');
    expect(r.reply).toMatch(/replace your cart .*Shall I switch\?/);
    expect(names(await u.cart())).toEqual(['1xd-chole']);
    await u.say('no');
    // The offer is gone, so a later yes cannot revive it.
    await u.say('what is in my cart');
    await u.say('yes');
    expect(names(await u.cart())).toEqual(['1xd-chole']);
    expect(await u.orders()).toHaveLength(0);
    await u.say('order a plain thali');
    const yes = await u.say('yes');
    expect(names(await u.cart())).toEqual(['1xd-trap-ok']);
    expect(yes.meta.preview).toBeTruthy();
    expect(await u.orders()).toHaveLength(0);
  });
  it('swaps "it", changes a bare quantity and offers something really cheaper', async () => {
    const u = await start({ budget: 1000 });
    await u.say('order paneer tikka masala');
    await u.say('swap it for chole');
    expect(names(await u.cart())).toEqual(['1xd-chole']);
    await u.say('2 plates');
    expect(names(await u.cart())).toEqual(['2xd-chole']);
    await u.say('make it 1');
    const r = await u.say('cheaper please');
    for (const o of r.meta.options ?? []) expect(o.price).toBeLessThan(160);
    for (const i of (await u.cart()).items) expect(i.unit_price).toBeLessThanOrEqual(160);
  });
  it('treats "cancel it" as an order, not a dish', async () => {
    const u = await start({ budget: 1000 });
    await u.say('order chole masala');
    await u.say('add a lassi');
    await u.say('what is in my cart');
    expect((await u.say('cancel it')).reply).toMatch(/nothing to cancel/i);
    await u.say('checkout');
    await u.say('yes');
    expect((await u.say('cancel it')).reply).toMatch(/is cancelled/);
    expect((await u.orders())[0].status).toBe('CANCELLED');
  });
  it('says how it read a misspelling, and never swaps in a dish for an unknown word', async () => {
    const u = await start({ budget: 1000 });
    const r = await u.say('order panner tikka masala');
    expect(r.reply).toMatch(/I read "panner" as "paneer"/);
    expect(names(await u.cart())).toEqual(['1xd-paneer']);
    await u.say('clear the cart');
    const none = await u.say('order a jackfruit masala');
    expect(none.reply).toMatch(/matches "jackfruit"/);
    expect((await u.cart()).items).toEqual([]);
  });
  it('will not vouch for an allergen restaurants do not report', async () => {
    const u = await start({ budget: 1000 });
    await u.say('order the plain thali');
    const r = await u.say('add a mustard allergy');
    expect(r.reply).toMatch(/don't report mustard/);
    await u.say('yes');
    expect(await u.orders()).toHaveLength(0);
  });
  it('remembers the suggestions while a cart is open, and does not repeat them', async () => {
    const u = await start({ budget: 1000 });
    await u.say('order the plain thali');
    const shown = (await u.say('suggest chole or lassi')).meta.options;
    expect((await u.say('the last one')).reply).toContain(shown.at(-1).name);
    await u.say('no');
    const first = (await u.say('suggest something under 400')).meta.options.map(
      (o: Loose) => o.name,
    );
    const more = (await u.say('show me other options')).meta.options.map((o: Loose) => o.name);
    expect(more.filter((n: string) => first.includes(n))).toEqual([]);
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
    expect(c.limits.max_total).toBe(200);
    expect(c.total).toBeLessThanOrEqual(200);
    expect(c.items[0].dish_id).not.toBe('d-paneer');
  });
  it('changes the quantity after "ok 2" or "2 kar do" instead of placing the order', async () => {
    for (const text of ['2 kar do', 'make it 2']) {
      const u = await start({ diet: 'veg', budget: 1000 });
      await u.say('order chole masala');
      const r = await u.say(text);
      expect((await u.cart()).items).toMatchObject([{ dish_id: 'd-chole', quantity: 2 }]);
      expect(r.reply).toMatch(/Shall I place this order/);
    }
    for (const text of ['ok 2', 'yes, 450']) {
      const u = await start({ diet: 'veg', budget: 1000 });
      await u.say('order chole masala');
      await u.say(text);
      expect(await u.orders()).toEqual([]);
    }
  });
  it('uses a new address wherever in the message it is given', async () => {
    const u = await start({ diet: 'veg', budget: 1000 });
    const first = await u.say('order chole masala and deliver it to 5 Linking Road');
    expect(first.reply).toContain('at 5 Linking Road');
    const second = await u.say('looks right, but deliver to 14 Hauz Khas instead');
    expect(second.reply).toContain('at 14 Hauz Khas');
    expect(await u.orders()).toEqual([]);
    await u.say('yes');
    expect((await u.orders())[0].delivery_address.line).toBe('14 Hauz Khas');
  });
  it('keeps dairy out of a vegan order', async () => {
    const u = await start({ diet: 'nonveg', budget: 1000 });
    const r = await u.say('a vegan lassi');
    expect(r.reply).toMatch(/dairy/);
    const cart = await u.cart();
    expect(cart.items).toEqual([]);
    expect(cart.limits).toMatchObject({ diet: 'veg', allergens: ['dairy'] });
  });
  it('answers a question about the dish without changing the order', async () => {
    const u = await start({ diet: 'veg', budget: 1000 });
    await u.say('order chole masala');
    const before = await u.cart();
    const r = await u.say('ok but is it spicy?');
    expect(r.reply).toMatch(/Chole Masala.* is vegetarian, spice level \d of 5/);
    expect(r.reply).toMatch(/can't rule out anything else/);
    expect((await u.say('did it go through?')).reply).toMatch(/nothing has been ordered yet/i);
    expect((await u.cart()).items).toEqual(before.items);
    expect(await u.orders()).toEqual([]);
    expect((await u.say('order 25 lassi')).reply).toMatch(/up to 20/);
  });
  it('never drops an exclusion it cannot check in silence', async () => {
    const u = await start({ diet: 'nonveg', budget: 1000 });
    const r = await u.say('order something without onion');
    expect(r.reply).toMatch(/skip dishes that name onion.*don't always list ingredients/s);
    const cart = await u.cart();
    for (const i of cart.items) expect(['d-chole', 'd-chicken']).not.toContain(i.dish_id);
    // It still holds later in the conversation.
    const more = await u.say('what else do you have?');
    for (const o of more.meta.options ?? [])
      expect(['d-chole', 'd-chicken']).not.toContain(o.dish_id);
  });
  it('replaces a dish in the cart that the user then says they do not want', async () => {
    const u = await start({ diet: 'veg', budget: 1000 });
    await u.say('order chole masala');
    await u.say('no chole please');
    expect((await u.cart()).items.map((i: Loose) => i.dish_id)).not.toContain('d-chole');
  });
  it('takes "without milk" as a dairy exclusion in Hindi too', async () => {
    const u = await start({ diet: 'veg', budget: 1000 });
    const r = await u.say('ek lassi chahiye, bina doodh ke');
    expect(r.reply).toMatch(/dairy/);
    expect((await u.cart()).items).toEqual([]);
    expect((await u.cart()).limits.allergens).toContain('dairy');
  });
  it('does not add a second portion when the dish already added is chosen again', async () => {
    const u = await start({ diet: 'veg', budget: 1000 });
    await u.say('order chole masala');
    const again = await u.say('the first one');
    expect(again.reply).toMatch(/already in your cart/);
    expect((await u.cart()).items).toMatchObject([{ quantity: 1 }]);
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
    expect(r.reply).toMatch(/don't fit your veg diet/);
    expect((await u.cart()).items).toEqual([]);
  });
  it('flags a request over the usual budget and orders only after a yes to that', async () => {
    const u = await start({ budget: 300 });
    const r = await u.say('order 2 paneer tikka masala');
    expect(r.meta.preview.preview).toMatchObject({ total: 465, over_budget_by: 165 });
    expect(r.reply).toContain('₹165 over your usual ₹300 budget');
    expect(r.reply).toMatch(/go over your usual budget/);
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect((await u.orders())[0]).toMatchObject({ total: 465 });
  });
  it('never goes over a limit stated for the order', async () => {
    const u = await start({ budget: 1000 });
    const r = await u.say('order 2 paneer tikka masala under 300');
    expect((await u.cart()).items).toEqual([]);
    expect(r.reply).toMatch(/₹300 or less for 2/);
    // Raising the limit carries on with the same request.
    await u.say('ok, keep it under 500');
    expect(names(await u.cart())).toEqual(['2xd-paneer']);
  });
  it('reports a restaurant it cannot find instead of using a similar one', async () => {
    const u = await start();
    const r = await u.say('order from Spice House 7, whatever they recommend');
    expect(r.reply).toMatch(/can't find an open restaurant called "spice house 7"/i);
    expect(r.reply).toContain('Spice Route');
    expect((await u.cart()).items).toEqual([]);
    await u.say('order the chole masala from Spice Route');
    expect(names(await u.cart())).toEqual(['1xd-chole']);
  });
  it('explains which allergy hides a dish', async () => {
    const u = await start({ allergens: ['dairy'], budget: 1000 });
    const r = await u.say('I want paneer tikka masala');
    expect(r.reply).toMatch(/allergic to \(dairy\)/);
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
