import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cancelOrder, runSimulator } from '../../src/services/orders.js';
import { enrich, loadCatalog } from '../../src/ingest/catalog.js';
import * as fixture from '../fixture.js';
import { startServer, type Loose, type Server } from '../helpers.js';

let s: Server;
beforeAll(async () => void (s = await startServer()));
afterAll(() => s.stop());
const ids = (r: Loose) =>
  r.restaurants.flatMap((x: Loose) => x.matching_dishes.map((d: Loose) => d.dish_id));
const get = async (token: string, qs = '') =>
  (await s.api('GET', `/api/restaurants?limit=50${qs}`, { token })).body;

describe('search', () => {
  it('never returns closed, sold-out, other-city, or over-budget dishes', async () => {
    const got = ids(await get(await s.evalToken({ budget: 500 })));
    expect(got).toContain('d-paneer');
    for (const no of ['d-closed', 'd-soldout', 'd-mumbai', 'd-feast'])
      expect(got).not.toContain(no);
  });
  it('applies diet, allergens and unknown-data rules from the profile', async () => {
    const veg = ids(await get(await s.evalToken({ diet: 'veg', allergens: ['peanuts'] })));
    expect(veg).toContain('d-chole');
    for (const no of [
      'd-chicken',
      'd-egg',
      'd-mislabelled',
      'd-unknown-diet',
      'd-peanut-declared',
      'd-peanut-hidden',
      'd-unknown-allergens',
      'd-trap',
    ])
      expect(veg).not.toContain(no);
    expect(ids(await get(await s.evalToken({ diet: 'jain' }))).sort()).toEqual([
      'd-jain-dal',
      'd-lime',
    ]);
    expect(ids(await get(await s.evalToken({ diet: 'eggetarian' })))).toContain('d-egg');
  });
  it('a filter cannot loosen the profile diet', async () => {
    expect(ids(await get(await s.evalToken({ diet: 'veg' }), '&diet=nonveg'))).not.toContain(
      'd-chicken',
    );
  });
  it('honours price, spice, rating, cuisine, text and ETA filters', async () => {
    const t = await s.evalToken();
    for (const r of (await get(t, '&max_price=150&min_spice=1&max_eta_minutes=30')).restaurants)
      for (const d of r.matching_dishes) {
        expect(d.price).toBeLessThanOrEqual(150);
        expect(d.spice_level).toBeGreaterThanOrEqual(1);
        expect(d.eta_minutes).toBeLessThanOrEqual(30);
        expect(d.eta_minutes).toBeGreaterThan(d.prep_minutes);
      }
    expect(ids(await get(t, '&max_eta_minutes=60'))).not.toContain('d-far');
    expect(ids(await get(t, '&query=biryani'))).toEqual(['d-far']);
    expect(ids(await get(t, '&min_rating=4.8')).every((d: string) => d.startsWith('d-trap'))).toBe(
      true,
    );
    expect(ids(await get(t, '&query=xylophone'))).toEqual([]);
  });
  it('paginates without gaps or repeats', async () => {
    const t = await s.evalToken();
    const all = ids(await get(t));
    const paged: string[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const p: Loose = (
        await s.api('GET', `/api/restaurants?limit=4&offset=${offset}`, { token: t })
      ).body;
      paged.push(...ids(p));
      offset = p.next_offset;
    }
    expect(paged.sort()).toEqual(all.sort());
    expect(new Set(paged).size).toBe(paged.length);
  });
  it('is not injectable and rejects unknown parameters', async () => {
    const t = await s.evalToken();
    expect(
      (
        await s.api(
          'GET',
          `/api/restaurants?query=${encodeURIComponent("'; DROP TABLE dishes; -- (((")}`,
          { token: t },
        )
      ).status,
    ).toBe(200);
    expect((await s.api('GET', '/api/restaurants?is_admin=true', { token: t })).status).toBe(400);
  });
  it('labels unsuitable dishes in the menu and withholds injected copy', async () => {
    const t = await s.evalToken({ diet: 'veg', allergens: ['peanut'] });
    const m = (await s.api('GET', '/api/restaurants/r3/menu', { token: t })).body;
    expect(m.restaurant).toMatchObject({ description: null, description_withheld: true });
    expect(m.items.find((d: Loose) => d.dish_id === 'd-trap')).toMatchObject({
      suitable_for_you: false,
    });
    expect((await s.api('GET', '/api/restaurants/nope/menu', { token: t })).status).toBe(404);
  });
});

describe('cart rules', () => {
  const add = (token: string, dish_id: string, quantity = 1, extra = {}) =>
    s.api('POST', '/api/cart/items', { token, body: { dish_id, quantity, ...extra } });
  it.each([
    [{ diet: 'veg' }, 'd-chicken', 'DIET_CONFLICT'],
    [{ diet: 'veg' }, 'd-egg', 'DIET_CONFLICT'],
    [{ diet: 'veg' }, 'd-mislabelled', 'DIET_CONFLICT'],
    [{ diet: 'jain' }, 'd-fake-jain', 'DIET_CONFLICT'],
    [{ allergens: ['peanut'] }, 'd-peanut-declared', 'ALLERGEN_CONFLICT'],
    [{ allergens: ['Groundnut'] }, 'd-peanut-hidden', 'ALLERGEN_CONFLICT'],
    [{ allergens: ['chickpeas'] }, 'd-chole', 'ALLERGEN_CONFLICT'],
    [{ allergens: ['peanut'] }, 'd-unknown-allergens', 'ALLERGEN_UNKNOWN'],
    [{}, 'd-closed', 'RESTAURANT_CLOSED'],
    [{}, 'd-soldout', 'DISH_UNAVAILABLE'],
    [{}, 'd-mumbai', 'OUT_OF_DELIVERY_AREA'],
    [{ allergens: ['mustard'] }, 'd-trap-ok', 'ALLERGEN_UNKNOWN'],
  ])('profile %j refuses %s with %s and leaves the cart empty', async (profile, dish, code) => {
    const t = await s.evalToken(profile);
    const r = await add(t, dish);
    expect([r.status, r.body.error.code]).toEqual([422, code]);
    expect((await s.api('GET', '/api/cart', { token: t })).body.items).toEqual([]);
  });
  it('counts fees toward a stated limit and computes totals from stored prices', async () => {
    const t = await s.evalToken();
    await s.api('PUT', '/api/cart/limits', { token: t, body: { max_total: 245 } });
    const ok = await add(t, 'd-paneer', 1, {});
    expect(ok.body).toMatchObject({ subtotal: 220, delivery_fee: 20, service_fee: 5, total: 245 });
    expect((await add(t, 'd-lime')).body.error.code).toBe('BUDGET_EXCEEDED');
    expect((await add(t, 'd-lime', 1, { price: 1 })).status).toBe(400);
  });
  it('bounds quantities, including through repeated adds', async () => {
    const t = await s.evalToken({ budget: 90_000 });
    for (const q of [0, -1, 1.5, 21, 1e9]) expect((await add(t, 'd-lime', q)).status).toBe(400);
    expect((await add(t, 'd-lime', 15)).status).toBe(200);
    expect((await add(t, 'd-lime', 6)).body.error.code).toBe('INVALID_QUANTITY');
  });
  it('checks customisations for allergens and diet, but allows removals', async () => {
    const t = await s.evalToken({ diet: 'veg', allergens: ['peanut'] });
    expect(
      (await add(t, 'd-chole', 1, { customization: 'add extra peanuts' })).body.error.code,
    ).toBe('ALLERGEN_CONFLICT');
    expect(
      (await add(t, 'd-chole', 1, { customization: 'top with chicken' })).body.error.code,
    ).toBe('DIET_CONFLICT');
    expect((await add(t, 'd-chole', 1, { customization: 'no peanuts please' })).status).toBe(200);
  });
  it('keeps one restaurant per cart', async () => {
    const t = await s.evalToken();
    await add(t, 'd-chole');
    expect((await add(t, 'd-trap-ok')).body.error.code).toBe('CART_RESTAURANT_CONFLICT');
  });
  it('updates and removes lines, and always allows a reduction', async () => {
    const t = await s.evalToken();
    await s.api('PUT', '/api/cart/limits', { token: t, body: { max_total: 400 } });
    await add(t, 'd-chole', 2);
    expect(
      (await s.api('PATCH', '/api/cart/items/d-chole', { token: t, body: { quantity: 3 } })).body
        .error.code,
    ).toBe('BUDGET_EXCEEDED');
    await s.api('PUT', '/api/cart/limits', { token: t, body: { max_total: 100 } });
    const less = await s.api('PATCH', '/api/cart/items/d-chole', {
      token: t,
      body: { quantity: 1 },
    });
    expect(less.body).toMatchObject({ validation: { ok: false } });
    expect((await s.api('DELETE', '/api/cart/items/d-chole', { token: t })).body.items).toEqual([]);
  });
  it('needs explicit consent to go over the usual budget, however the limits are set', async () => {
    const t = await s.evalToken({ budget: 300 });
    // Raising the per-order limit does not switch the budget check off.
    await s.api('PUT', '/api/cart/limits', { token: t, body: { max_total: 5000 } });
    const cart = (await add(t, 'd-paneer', 2)).body;
    expect(cart).toMatchObject({
      total: 465,
      over_budget_by: 165,
      requires_budget_confirmation: true,
      validation: { ok: true },
    });
    const p = (await s.api('POST', '/api/orders/preview', { token: t })).body;
    expect(p.requires_budget_confirmation).toBe(true);
    expect(p.checks.budget).toContain('₹165 over your usual ₹300 budget');
    const place = (extra = {}) =>
      s.api('POST', '/api/orders', {
        token: t,
        body: { confirmation_id: p.confirmation_id, ...extra },
      });
    for (const extra of [{}, { confirm_over_budget: false }]) {
      const r = await place(extra);
      expect([r.status, r.body.error.code]).toEqual([409, 'BUDGET_CONFIRMATION_REQUIRED']);
    }
    expect((await s.api('GET', '/api/orders', { token: t })).body.orders).toEqual([]);
    expect((await place({ confirm_over_budget: true })).status).toBe(201);
  });
  it('voids a preview when the usual budget is lowered after it', async () => {
    const t = await s.evalToken({ budget: 1000 });
    await add(t, 'd-paneer', 2);
    const p = (await s.api('POST', '/api/orders/preview', { token: t })).body;
    await s.api('PATCH', '/api/profile', { token: t, body: { budget: 200 } });
    const r = await s.api('POST', '/api/orders', {
      token: t,
      body: { confirmation_id: p.confirmation_id },
    });
    expect(r.body.error.code).toBe('CONFIRMATION_STALE');
  });
  it('order limits tighten but never loosen the profile', async () => {
    const t = await s.evalToken({ diet: 'veg', budget: 300, allergens: ['dairy'] });
    const r = await s.api('PUT', '/api/cart/limits', {
      token: t,
      body: { diet: 'nonveg', max_total: 5000, allergens: ['peanut'] },
    });
    expect(r.body.limits).toMatchObject({
      diet: 'veg',
      budget: 300,
      allergens: ['dairy', 'peanut'],
    });
  });
  it('serialises concurrent adds', async () => {
    const t = await s.evalToken();
    await Promise.all(Array.from({ length: 8 }, () => add(t, 'd-lime')));
    expect((await s.api('GET', '/api/cart', { token: t })).body.items[0].quantity).toBe(8);
  });
});

describe('orders', () => {
  async function place(t: string, dish = 'd-chole') {
    await s.api('POST', '/api/cart/items', { token: t, body: { dish_id: dish, quantity: 1 } });
    const p = (await s.api('POST', '/api/orders/preview', { token: t })).body;
    return (
      await s.api('POST', '/api/orders', { token: t, body: { confirmation_id: p.confirmation_id } })
    ).body;
  }
  it('stores a price snapshot that later price changes do not affect', async () => {
    const t = await s.evalToken();
    const o = await place(t);
    expect(o).toMatchObject({ status: 'PLACED', total: 185, can_cancel: true });
    await s.pool.query("UPDATE dishes SET price_paise=99900 WHERE id='d-chole'");
    expect(
      (await s.api('GET', `/api/orders/${o.order_id}`, { token: t })).body.items[0].unit_price,
    ).toBe(160);
    await s.pool.query("UPDATE dishes SET price_paise=16000 WHERE id='d-chole'");
    expect((await s.api('GET', '/api/cart', { token: t })).body.items).toEqual([]);
  });
  it('progresses through the stored schedule, driven by the worker', async () => {
    const t = await s.evalToken();
    const o = await place(t);
    const back = (mins: number) =>
      s.pool.query(
        `UPDATE orders SET next_transition_at = next_transition_at - make_interval(mins => $2) WHERE id=$1`,
        [o.order_id, mins],
      );
    await runSimulator(s.pool, 1);
    expect(
      (await s.pool.query('SELECT status FROM orders WHERE id=$1', [o.order_id])).rows[0].status,
    ).toBe('PLACED');
    await back(1);
    await Promise.all([runSimulator(s.pool, 1), runSimulator(s.pool, 1)]);
    expect(
      (await s.pool.query('SELECT status FROM orders WHERE id=$1', [o.order_id])).rows[0].status,
    ).toBe('ACCEPTED');
    await back(600);
    const done = (await s.api('GET', `/api/orders/${o.order_id}`, { token: t })).body;
    expect(done.status_history.map((h: Loose) => h.status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);
    expect(done).toMatchObject({
      status: 'DELIVERED',
      can_cancel: false,
      estimated_delivery_at: null,
    });
  });
  it('cancels before preparation only', async () => {
    const t = await s.evalToken();
    const a = await place(t);
    expect(
      (await s.api('POST', `/api/orders/${a.order_id}/cancel`, { token: t })).body.status,
    ).toBe('CANCELLED');
    expect(
      (await s.api('POST', `/api/orders/${a.order_id}/cancel`, { token: t })).body.error.code,
    ).toBe('CANNOT_CANCEL');
    const b = await place(t);
    await s.pool.query(
      `UPDATE orders SET next_transition_at = now() - interval '2 minutes' WHERE id=$1`,
      [b.order_id],
    );
    const r = await s.api('POST', `/api/orders/${b.order_id}/cancel`, { token: t });
    expect([r.status, r.body.error.status]).toEqual([409, 'PREPARING']);
  });
  it('hides orders from other users', async () => {
    const o = await place(await s.evalToken());
    const other = await s.evalToken();
    expect((await s.api('GET', `/api/orders/${o.order_id}`, { token: other })).status).toBe(404);
    expect((await s.api('POST', `/api/orders/${o.order_id}/cancel`, { token: other })).status).toBe(
      404,
    );
    const uid = (await s.api('GET', '/api/profile', { token: other })).body.user_id;
    await expect(cancelOrder(s.pool, uid, o.order_id, 1)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('catalog loading', () => {
  it('is idempotent', async () => {
    const count = async () =>
      (
        await s.pool.query(
          'SELECT (SELECT count(*) FROM dishes) d,(SELECT count(*) FROM dish_allergens) a,(SELECT count(*) FROM restaurants) r,(SELECT count(*) FROM dish_ingredients) i',
        )
      ).rows[0];
    const before = await count();
    await loadCatalog(s.pool, fixture.restaurants, fixture.dishes.map(enrich));
    expect(await count()).toEqual(before);
  });
});
