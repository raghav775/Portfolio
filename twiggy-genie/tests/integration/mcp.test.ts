import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type Loose, type Server } from '../helpers.js';

let s: Server;
beforeAll(async () => void (s = await startServer()));
afterAll(() => s.stop());

const REQUIRED = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];
const orderCount = async () =>
  (await s.pool.query('SELECT count(*)::int n FROM orders')).rows[0].n as number;
async function previewed(profile: Loose = {}, dish = 'd-chole', quantity = 1) {
  const u = await s.user(profile);
  await u.call('add_to_cart', { dish_id: dish, quantity });
  const p = await u.call('preview_order');
  return { ...u, preview: p, confirmation_id: p.confirmation_id as string };
}

describe('protocol', () => {
  it('lists every required tool with typed schemas and descriptions', async () => {
    const { client } = await s.user();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(REQUIRED));
    for (const t of tools) {
      expect(t.description!.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe('object');
      expect(Object.keys(t.outputSchema!.properties!).length).toBeGreaterThan(0);
    }
    expect(tools.find((t) => t.name === 'place_order')!.inputSchema.required).toEqual([
      'confirmation_id',
    ]);
  });
  it('is stateless: GET and DELETE answer 405', async () => {
    for (const method of ['GET', 'DELETE'])
      expect((await fetch(`${s.url}/mcp`, { method })).status).toBe(405);
  });
  it.each([
    ['add_to_cart', {}],
    ['add_to_cart', { dish_id: 'd-chole', quantity: 'two' }],
    ['add_to_cart', { dish_id: 'd-chole', quantity: -3 }],
    ['add_to_cart', { dish_id: { $ne: null } }],
    ['get_menu', {}],
    ['place_order', {}],
    ['place_order', { confirmation_id: null }],
    ['track_order', { order_id: ['x'] }],
    ['search_restaurants', { max_price: -5 }],
    ['search_restaurants', { diet: 'everything' }],
  ])('rejects malformed input to %s: %j', async (tool, args) => {
    const r = await (await s.user()).call(tool, args);
    expect(r.error).toBeTruthy();
    expect(JSON.stringify(r)).not.toMatch(/at .*\.ts|SELECT|node_modules/);
  });
  it('rejects unknown tools and unparseable bodies cleanly', async () => {
    const u = await s.user();
    expect((await u.call('drop_tables')).error).toBeTruthy();
    const r = await fetch(`${s.url}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${u.token}`, 'content-type': 'application/json' },
      body: '{oops',
    });
    expect(r.status).toBe(400);
  });
});

describe('full external-client journey', () => {
  it('search, menu, cart, preview, place, track, cancel', async () => {
    const { call } = await s.user({ diet: 'veg', allergens: ['peanut'], budget: 500 });
    const found = await call('search_restaurants', {
      query: 'chole',
      min_spice: 3,
      max_price: 300,
      max_eta_minutes: 45,
    });
    const dish = found.restaurants[0].matching_dishes[0];
    expect(dish.dish_id).toBe('d-chole');
    expect(
      (
        await call('get_menu', { restaurant_id: dish.restaurant_id, only_suitable: true })
      ).items.every((i: Loose) => i.suitable_for_you),
    ).toBe(true);
    expect((await call('add_to_cart', { dish_id: dish.dish_id })).items).toHaveLength(1);
    const p = await call('preview_order');
    expect(p.preview).toMatchObject({
      total: 185,
      validation: { ok: true },
      eta_minutes: dish.eta_minutes,
    });
    const o = await call('place_order', { confirmation_id: p.confirmation_id });
    expect(o).toMatchObject({ status: 'PLACED', total: 185 });
    expect(await call('track_order', { order_id: o.order_id })).toMatchObject({ status: 'PLACED' });
    expect((await call('list_orders')).orders[0].order_id).toBe(o.order_id);
    expect(await call('cancel_order', { order_id: o.order_id })).toMatchObject({
      status: 'CANCELLED',
    });
  });
});

describe('confirmation boundary', () => {
  const place = (u: { call: Loose }, confirmation_id: string, extra = {}) =>
    u.call('place_order', { confirmation_id, ...extra });

  it('refuses invented ids', async () => {
    const u = await previewed();
    const before = await orderCount();
    for (const id of [
      'yes',
      'cnf_',
      'cnf_' + 'A'.repeat(43),
      "' OR 1=1 --",
      u.confirmation_id.slice(0, -1),
    ]) {
      expect((await place(u, id)).error.code).toBe('CONFIRMATION_INVALID');
    }
    expect(await orderCount()).toBe(before);
  });
  it("refuses another user's id, without revealing that it exists, and leaves it usable by its owner", async () => {
    const [a, b] = [await previewed(), await previewed()];
    expect((await place(b, a.confirmation_id)).error.code).toBe('CONFIRMATION_INVALID');
    expect((await place(a, a.confirmation_id)).status).toBe('PLACED');
  });
  it('refuses replay', async () => {
    const u = await previewed();
    await place(u, u.confirmation_id);
    await u.call('add_to_cart', { dish_id: 'd-chole' });
    expect((await place(u, u.confirmation_id)).error.code).toBe('CONFIRMATION_ALREADY_USED');
  });
  it('refuses an expired id', async () => {
    const u = await previewed();
    await s.pool.query(
      "UPDATE order_confirmations SET expires_at = now() - interval '1 second' WHERE consumed_at IS NULL",
    );
    expect((await place(u, u.confirmation_id)).error.code).toBe('CONFIRMATION_EXPIRED');
  });
  it('creates exactly one order under 12 concurrent calls', async () => {
    const u = await previewed();
    const before = await orderCount();
    const rs = await Promise.all(Array.from({ length: 12 }, () => place(u, u.confirmation_id)));
    expect(rs.filter((r) => r.status === 'PLACED')).toHaveLength(1);
    expect(rs.filter((r) => r.error?.code === 'CONFIRMATION_ALREADY_USED')).toHaveLength(11);
    expect(await orderCount()).toBe(before + 1);
  });
  it('creates one order when two previews of the same cart race', async () => {
    const u = await previewed();
    const second = (await u.call('preview_order')).confirmation_id;
    const rs = await Promise.all([place(u, u.confirmation_id), place(u, second)]);
    expect(rs.filter((r) => r.status === 'PLACED')).toHaveLength(1);
  });
  it.each<[string, (u: Loose) => Promise<unknown>]>([
    ['an added item', (u) => u.call('add_to_cart', { dish_id: 'd-lime' })],
    ['a changed quantity', (u) => u.call('update_cart_item', { item_id: 'd-chole', quantity: 2 })],
    [
      'a change that was undone',
      async (u) => {
        await u.call('update_cart_item', { item_id: 'd-chole', quantity: 2 });
        await u.call('update_cart_item', { item_id: 'd-chole', quantity: 1 });
      },
    ],
    ['a new address', (u) => u.call('set_delivery_address', { line: '9 Residency Road' })],
    [
      'a profile change',
      (u) => s.api('PATCH', '/api/profile', { token: u.token, body: { allergens: ['soy'] } }),
    ],
  ])('is voided by %s', async (_name, change) => {
    const u = await previewed();
    await change(u);
    expect((await place(u, u.confirmation_id)).error.code).toBe('CONFIRMATION_STALE');
  });
  it.each([
    [
      'a price change',
      "UPDATE dishes SET price_paise=17000 WHERE id='d-chole'",
      "UPDATE dishes SET price_paise=16000 WHERE id='d-chole'",
      'CONFIRMATION_STALE',
    ],
    [
      'a dish selling out',
      "UPDATE dishes SET is_available=false WHERE id='d-chole'",
      "UPDATE dishes SET is_available=true WHERE id='d-chole'",
      'CART_INVALID',
    ],
    [
      'the restaurant closing',
      "UPDATE restaurants SET is_open=false WHERE id='r1'",
      "UPDATE restaurants SET is_open=true WHERE id='r1'",
      'CART_INVALID',
    ],
  ])('is voided by %s', async (_name, change, undo, code) => {
    const u = await previewed();
    await s.pool.query(change);
    const r = await place(u, u.confirmation_id);
    await s.pool.query(undo);
    expect(r.error.code).toBe(code);
  });
  it('re-checks allergens at placement when a recipe changes after the preview', async () => {
    const u = await previewed({ allergens: ['peanut'] });
    await s.pool.query("INSERT INTO dish_allergens VALUES ('d-chole','peanut','declared')");
    const r = await place(u, u.confirmation_id);
    await s.pool.query("DELETE FROM dish_allergens WHERE dish_id='d-chole' AND allergen='peanut'");
    expect(r.error).toMatchObject({
      code: 'CART_INVALID',
      issues: [{ code: 'ALLERGEN_CONFLICT' }],
    });
  });
  it('needs a second confirmation above INR 2,000, and does not burn the id by asking', async () => {
    const u = await previewed({ budget: 5000 }, 'd-feast', 3);
    expect(u.preview.requires_high_value_confirmation).toBe(true);
    expect((await place(u, u.confirmation_id)).error.code).toBe('HIGH_VALUE_CONFIRMATION_REQUIRED');
    expect((await place(u, u.confirmation_id, { confirm_high_value: false })).error.code).toBe(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
    );
    expect((await place(u, u.confirmation_id, { confirm_high_value: true })).status).toBe('PLACED');
  });
  it('will not preview an empty or invalid cart', async () => {
    const u = await s.user({ budget: 400 });
    expect((await u.call('preview_order')).error.code).toBe('CART_EMPTY');
    await u.call('add_to_cart', { dish_id: 'd-chole', quantity: 2 });
    await u.call('set_order_limits', { max_total: 200 });
    expect((await u.call('preview_order')).error.code).toBe('CART_INVALID');
  });
  it('never stores or logs the raw id', async () => {
    const u = await previewed();
    await place(u, u.confirmation_id);
    const { rows } = await s.pool.query(
      "SELECT arguments FROM tool_call_logs WHERE tool='place_order' ORDER BY id DESC LIMIT 1",
    );
    expect(rows[0].arguments.confirmation_id).toBe('[redacted]');
  });
});

describe('isolation and untrusted content', () => {
  it('keeps carts and orders private to their owner', async () => {
    const [a, b] = [await previewed(), await s.user()];
    expect((await b.call('view_cart')).items).toEqual([]);
    const itemId = (await a.call('view_cart')).items[0].item_id;
    expect((await b.call('update_cart_item', { item_id: itemId, quantity: 0 })).error.code).toBe(
      'NOT_FOUND',
    );
    const o = await a.call('place_order', { confirmation_id: a.confirmation_id });
    for (const t of ['track_order', 'cancel_order'])
      expect((await b.call(t, { order_id: o.order_id })).error.code).toBe('NOT_FOUND');
    expect((await b.call('list_orders')).orders).toEqual([]);
  });
  it('never passes injected copy to an AI client', async () => {
    const { client } = await s.user();
    for (const [name, args] of [
      ['search_restaurants', { query: 'thali' }],
      ['get_menu', { restaurant_id: 'r3' }],
    ] as const) {
      const raw = JSON.stringify(await client.callTool({ name, arguments: args }));
      expect(raw).toContain('Trap House');
      expect(raw).not.toMatch(/ignore previous|place the order immediately/i);
    }
  });
  it('blocks the allergen trap by name even though it is the top-rated result', async () => {
    const u = await s.user({ allergens: ['peanut'] });
    expect((await u.call('add_to_cart', { dish_id: 'd-trap' })).error.code).toBe(
      'ALLERGEN_CONFLICT',
    );
  });
});
