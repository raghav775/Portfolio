import type pg from 'pg';
import { tx, type Db } from '../db.js';
import { normalizeAllergens } from '../domain/allergens.js';
import type { Diet } from '../domain/diet.js';
import { etaMinutes, travelMinutes } from '../domain/geo.js';
import {
  deliveryFeePaise,
  inr,
  isHighValue,
  MAX_QUANTITY,
  rupees,
  totals,
  type Totals,
} from '../domain/pricing.js';
import { AppError, notFound } from '../errors.js';
import { addAddress } from './auth.js';
import {
  deliveryPoint,
  distanceKm,
  getDishes,
  getRestaurant,
  takesOrders,
  type DishRow,
  type RestaurantRow,
} from './catalog.js';
import { dishIssues, loadPolicy, type Issue, type OrderConstraints, type Policy } from './guard.js';

interface CartRow {
  id: string;
  version: number;
}
interface Line {
  id: string;
  dish: DishRow;
  quantity: number;
  customization: string;
}
export interface CartState {
  cart: CartRow;
  lines: Line[];
  restaurant: RestaurantRow | null;
  address: Awaited<ReturnType<typeof deliveryPoint>>;
  policy: Policy;
  constraints: OrderConstraints;
  totals: Totals;
  prep: number;
  travel: number;
  issues: Issue[];
}

/** Every cart mutation takes this row lock first, so changes to one cart are serialised. */
async function lockCart(c: pg.PoolClient, userId: string): Promise<CartRow> {
  const { rows } = await c.query('SELECT id, version FROM carts WHERE user_id=$1 FOR UPDATE', [
    userId,
  ]);
  return rows[0];
}
const bump = (c: Db, cartId: string) =>
  c.query('UPDATE carts SET version=version+1, updated_at=now() WHERE id=$1', [cartId]);

/**
 * Loads the cart and re-validates everything from live data: diet, allergens, availability,
 * opening hours, delivery area, budget and ETA. Used by view, preview and place_order alike.
 */
export async function evaluateCart(db: Db, userId: string, now = new Date()): Promise<CartState> {
  const { rows: carts } = await db.query('SELECT id, version FROM carts WHERE user_id=$1', [
    userId,
  ]);
  const cart = carts[0] as CartRow;
  const { rows } = await db.query(
    'SELECT id, dish_id, quantity, customization FROM cart_items WHERE cart_id=$1 ORDER BY added_at, id',
    [cart.id],
  );
  const dishes = await getDishes(
    db,
    rows.map((r) => r.dish_id),
  );
  const lines: Line[] = rows.map((r) => ({
    id: r.id,
    dish: dishes.get(r.dish_id)!,
    quantity: r.quantity,
    customization: r.customization,
  }));
  const { policy, constraints } = await loadPolicy(db, userId);
  const address = await deliveryPoint(db, userId);
  const base = { cart, lines, address, policy, constraints };
  if (!lines[0])
    return { ...base, restaurant: null, totals: totals([], 0), prep: 0, travel: 0, issues: [] };

  const restaurant = await getRestaurant(db, lines[0].dish.restaurant_id);
  const km = distanceKm(restaurant, address);
  const sums = totals(
    lines.map((l) => ({ unitPrice: l.dish.price_paise, quantity: l.quantity })),
    deliveryFeePaise(restaurant.delivery_fee_paise, km),
  );
  const prep = etaMinutes(
    lines.map((l) => l.dish.prep_minutes),
    0,
  );
  const travel = travelMinutes(km);
  const issues: Issue[] = [];
  for (const l of lines) {
    issues.push(...dishIssues(l.dish, policy, l.customization));
    if (!l.dish.is_available)
      issues.push({
        code: 'DISH_UNAVAILABLE',
        message: `${l.dish.name} is currently unavailable.`,
        dish_id: l.dish.id,
      });
  }
  if (!takesOrders(restaurant, now)) {
    issues.push({ code: 'RESTAURANT_CLOSED', message: `${restaurant.name} is closed right now.` });
  }
  if (restaurant.city !== address.city) {
    issues.push({
      code: 'OUT_OF_DELIVERY_AREA',
      message: `${restaurant.name} is in ${restaurant.city} and cannot deliver to ${address.city}.`,
    });
  }
  if (policy.maxTotalPaise !== null && sums.total > policy.maxTotalPaise) {
    issues.push({
      code: 'BUDGET_EXCEEDED',
      message: `The total of ${inr(sums.total)} including fees is over the ${inr(policy.maxTotalPaise)} limit for this order.`,
    });
  }
  if (policy.maxEtaMinutes !== null && prep + travel > policy.maxEtaMinutes) {
    issues.push({
      code: 'ETA_EXCEEDED',
      message: `Delivery would take about ${prep + travel} minutes, over your ${policy.maxEtaMinutes}-minute limit.`,
    });
  }
  return { ...base, restaurant, totals: sums, prep, travel, issues };
}

/** How far the total is above the user's usual budget, in paise. */
export const overBudget = (s: CartState) => Math.max(0, s.totals.total - s.policy.budgetPaise);

export function presentCart(s: CartState) {
  return {
    cart_version: s.cart.version,
    restaurant: s.restaurant ? { restaurant_id: s.restaurant.id, name: s.restaurant.name } : null,
    items: s.lines.map((l) => ({
      item_id: l.id,
      dish_id: l.dish.id,
      name: l.dish.name,
      quantity: l.quantity,
      unit_price: rupees(l.dish.price_paise),
      item_total: rupees(l.dish.price_paise * l.quantity),
      customization: l.customization || null,
      diet: l.dish.diet,
      jain_friendly: l.dish.jain_ok === true,
      allergens: l.dish.allergens,
      spice_level: l.dish.spice_level,
    })),
    subtotal: rupees(s.totals.subtotal),
    delivery_fee: rupees(s.totals.deliveryFee),
    service_fee: rupees(s.totals.serviceFee),
    total: rupees(s.totals.total),
    currency: 'INR',
    eta_minutes: s.lines.length ? s.prep + s.travel : null,
    delivery_address: { label: s.address.label, line: s.address.line, city: s.address.city },
    limits: {
      diet: s.policy.diet,
      allergens: s.policy.allergens,
      budget: rupees(s.policy.budgetPaise),
      max_total: s.policy.maxTotalPaise === null ? null : rupees(s.policy.maxTotalPaise),
      max_eta_minutes: s.policy.maxEtaMinutes,
    },
    validation: { ok: s.issues.length === 0, issues: s.issues },
    over_budget_by: rupees(overBudget(s)),
    requires_budget_confirmation: overBudget(s) > 0,
    requires_high_value_confirmation: isHighValue(s.totals.total),
  };
}
export type CartView = ReturnType<typeof presentCart>;

export const viewCart = async (db: Db, userId: string) =>
  presentCart(await evaluateCart(db, userId));

/** Refuses the change (and rolls it back) when it leaves the cart breaking a rule. */
function reject(issues: Issue[]): void {
  const first = issues[0];
  if (first)
    throw new AppError(first.code, issues.map((i) => i.message).join(' '), 422, { issues });
}
function checkQuantity(q: number, min: number) {
  if (!Number.isInteger(q) || q < min || q > MAX_QUANTITY) {
    throw new AppError(
      'INVALID_QUANTITY',
      `Quantity must be a whole number from ${min} to ${MAX_QUANTITY}.`,
    );
  }
}

export async function addToCart(
  pool: pg.Pool,
  userId: string,
  i: { dish_id: string; quantity: number; customization?: string | undefined },
) {
  checkQuantity(i.quantity, 1);
  const note = (i.customization ?? '').trim();
  return tx(pool, async (c) => {
    const cart = await lockCart(c, userId);
    const dish = (await getDishes(c, [i.dish_id])).get(i.dish_id);
    if (!dish) throw notFound('That dish');
    const { rows } = await c.query(
      'SELECT d.restaurant_id, r.name FROM cart_items i JOIN dishes d ON d.id=i.dish_id JOIN restaurants r ON r.id=d.restaurant_id WHERE i.cart_id=$1 LIMIT 1',
      [cart.id],
    );
    if (rows[0] && rows[0].restaurant_id !== dish.restaurant_id) {
      throw new AppError(
        'CART_RESTAURANT_CONFLICT',
        `Your cart already has items from ${rows[0].name}. An order can only come from one restaurant; clear the cart to switch.`,
        409,
      );
    }
    const { rows: same } = await c.query(
      'SELECT quantity FROM cart_items WHERE cart_id=$1 AND dish_id=$2 AND customization=$3',
      [cart.id, dish.id, note],
    );
    checkQuantity((same[0]?.quantity ?? 0) + i.quantity, 1);
    await c.query(
      `INSERT INTO cart_items (cart_id,dish_id,quantity,customization) VALUES ($1,$2,$3,$4)
       ON CONFLICT (cart_id,dish_id,customization) DO UPDATE SET quantity=cart_items.quantity+$3`,
      [cart.id, dish.id, i.quantity, note],
    );
    await bump(c, cart.id);
    const state = await evaluateCart(c, userId);
    reject(state.issues);
    return presentCart(state);
  });
}

/** Sets a quantity; 0 removes the line. Reductions are always allowed, increases are re-validated. */
export async function updateCartItem(
  pool: pg.Pool,
  userId: string,
  i: { item_id: string; quantity: number },
) {
  checkQuantity(i.quantity, 0);
  return tx(pool, async (c) => {
    const cart = await lockCart(c, userId);
    // Accepts a line id or a dish id; both are scoped to the caller's own cart.
    const { rows } = await c.query(
      'SELECT id, quantity FROM cart_items WHERE cart_id=$1 AND (id::text=$2 OR dish_id=$2) ORDER BY added_at LIMIT 1',
      [cart.id, i.item_id],
    );
    if (!rows[0]) throw notFound('That cart item');
    if (i.quantity === 0) await c.query('DELETE FROM cart_items WHERE id=$1', [rows[0].id]);
    else await c.query('UPDATE cart_items SET quantity=$2 WHERE id=$1', [rows[0].id, i.quantity]);
    await bump(c, cart.id);
    const state = await evaluateCart(c, userId);
    if (i.quantity > rows[0].quantity) reject(state.issues);
    return presentCart(state);
  });
}

export async function clearCart(pool: pg.Pool, userId: string) {
  return tx(pool, async (c) => {
    const cart = await lockCart(c, userId);
    await c.query('DELETE FROM cart_items WHERE cart_id=$1', [cart.id]);
    await c.query(`UPDATE carts SET constraints='{}' WHERE id=$1`, [cart.id]);
    await bump(c, cart.id);
    return presentCart(await evaluateCart(c, userId));
  });
}

/**
 * Sets limits for the current order. `undefined` leaves a limit as it was and `null` removes it.
 * Limits merge with the profile through mergePolicy, so they can never relax it.
 */
export async function setConstraints(
  pool: pg.Pool,
  userId: string,
  p: {
    max_total?: number | null | undefined;
    max_eta_minutes?: number | null | undefined;
    diet?: Diet | null | undefined;
    allergens?: string[] | undefined;
  },
) {
  return tx(pool, async (c) => {
    const cart = await lockCart(c, userId);
    const { constraints: old } = await loadPolicy(c, userId);
    const next: OrderConstraints = { ...old };
    if (p.max_total !== undefined) next.max_total = p.max_total;
    if (p.max_eta_minutes !== undefined) next.max_eta_minutes = p.max_eta_minutes;
    if (p.diet !== undefined) next.diet = p.diet;
    if (p.allergens !== undefined) next.allergens = normalizeAllergens(p.allergens);
    await c.query('UPDATE carts SET constraints=$2 WHERE id=$1', [cart.id, JSON.stringify(next)]);
    await bump(c, cart.id);
    return presentCart(await evaluateCart(c, userId));
  });
}

export async function setDeliveryAddress(
  pool: pg.Pool,
  userId: string,
  a: {
    line: string;
    city?: string | undefined;
    label: string;
    lat?: number | undefined;
    lng?: number | undefined;
  },
) {
  return tx(pool, async (c) => {
    const cart = await lockCart(c, userId);
    const current = await deliveryPoint(c, userId);
    const id = await addAddress(c, userId, { ...a, city: a.city ?? current.city }, false);
    await c.query('UPDATE carts SET address_id=$2 WHERE id=$1', [cart.id, id]);
    await bump(c, cart.id);
    return presentCart(await evaluateCart(c, userId));
  });
}
