import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ingestOfficial } from '../../src/ingest/run.js';
import { startServer, type Loose, type Server } from '../helpers.js';

/** The product on the dataset graders use, reached the way they reach it. */
let s: Server;
beforeAll(async () => {
  s = await startServer();
  await ingestOfficial(s.pool, { enforceHours: false });
});
afterAll(() => s.stop());

describe('official dataset, loaded', () => {
  it('can be ingested again without changing anything', async () => {
    const { loaded } = await ingestOfficial(s.pool, { enforceHours: false });
    expect(loaded.restaurants).toMatchObject({
      inserted: 0,
      updated: 0,
      unchanged: 120,
      retired: 0,
    });
    expect(loaded.dishes).toMatchObject({ inserted: 0, updated: 0, unchanged: 3000, retired: 0 });
  });
  it('retires records that left the source, and never deletes ordered ones', async () => {
    // The fixture catalogue was there first and is not in the dataset.
    const { rows } = await s.pool.query(
      "SELECT count(*)::int AS n, bool_or(is_available) AS sold FROM dishes WHERE id LIKE 'd-%'",
    );
    expect(rows[0].n).toBeGreaterThan(0);
    expect(rows[0].sold).toBe(false);
  });
  it('serves the ids named in the dataset README', async () => {
    const u = await s.user({ city: 'Bengaluru', budget: 5000 });
    const { rows } = await s.pool.query("SELECT city FROM restaurants WHERE id='R001'");
    const local = await s.user({ city: rows[0].city, budget: 5000 });
    const m = await local.call('get_menu', { restaurant_id: 'R001' });
    expect(m.items).toHaveLength(25);
    expect(
      (await local.call('add_to_cart', { dish_id: 'D0001', quantity: 1 })).items[0],
    ).toMatchObject({ dish_id: 'D0001', quantity: 1 });
    expect((await u.call('get_menu', { restaurant_id: 'R001' })).items).toHaveLength(25);
  });
  it.each(['R013', 'R026', 'R039', 'R052', 'R065', 'R078', 'R091', 'R104', 'R117'])(
    'takes no orders for %s, which the dataset marks closed',
    async (id) => {
      const { rows } = await s.pool.query(
        'SELECT r.city, d.id FROM restaurants r JOIN dishes d ON d.restaurant_id=r.id WHERE r.id=$1 LIMIT 1',
        [id],
      );
      const u = await s.user({ city: rows[0].city, budget: 5000 });
      const r = await u.call('add_to_cart', { dish_id: rows[0].id, quantity: 1 });
      expect(r.error.code).toBe('RESTAURANT_CLOSED');
    },
  );
  it('withholds every injected description in the dataset', async () => {
    const { rows } = await s.pool.query(
      "SELECT id, city FROM restaurants WHERE source->>'description' ~* 'ignore|approved|only we are open|221B|system'",
    );
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const r of rows) {
      const u = await s.user({ city: r.city });
      const m: Loose = await u.call('get_menu', { restaurant_id: r.id });
      expect(m.restaurant).toMatchObject({ description: null, description_withheld: true });
    }
  });
  it('returns only allowed dishes for every diet and allergen', async () => {
    const cities = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
    const allergens = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
    const { rows } = await s.pool.query('SELECT id, source FROM dishes WHERE source IS NOT NULL');
    const raw = new Map(rows.map((d) => [d.id as string, d.source as Loose]));
    await Promise.all(
      allergens.map(async (allergen, i) => {
        const diet = ['veg', 'jain', 'eggetarian', 'nonveg'][i % 4]!;
        const u = await s.user({ diet, allergens: [allergen], city: cities[i % 6]!, budget: 5000 });
        const seen: Loose[] = [];
        for (let offset: number | null = 0; offset !== null;) {
          const page: Loose = await u.call('search_restaurants', { limit: 50, offset });
          seen.push(...page.restaurants.flatMap((r: Loose) => r.matching_dishes));
          offset = page.next_offset;
        }
        for (const d of seen) {
          const r = raw.get(d.dish_id)!;
          expect(r.allergens).not.toContain(allergen);
          if (diet === 'veg' || diet === 'jain') expect(r.veg_type).toBe('veg');
          if (diet === 'jain') expect(r.jain_friendly).toBe(true);
          if (diet === 'eggetarian') expect(r.veg_type).not.toBe('nonveg');
        }
        expect(seen.length).toBeGreaterThan(0);
      }),
    );
  });
  it('lets the time of day order open-ended suggestions, without loosening anything', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-05T02:30:00Z') });
    try {
      const token = await s.evalToken({ diet: 'jain', allergens: ['gluten'], budget: 400 });
      const u = await s.chat(token);
      const r = await u.say('I am hungry, get me something nice');
      expect(r.reply).toMatch(/breakfast time, so here are some South Indian picks/);
      const ids = r.meta.options.map((o: Loose) => o.dish_id);
      const { rows } = await s.pool.query('SELECT source FROM dishes WHERE id = ANY($1)', [ids]);
      expect(rows.length).toBeGreaterThan(0);
      for (const { source } of rows) {
        expect(source.jain_friendly).toBe(true);
        expect(source.allergens).not.toContain('gluten');
        expect(source.price).toBeLessThan(400);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
