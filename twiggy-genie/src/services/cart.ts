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
import { looksInjected } from '../domain/injection.js';
import { AppError, notFound } from '../errors.js';
import { cartOwner, groupOf, type GroupInfo } from './groups.js';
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
  addedBy: string;
}
export interface CartState {
  /** Who is looking or acting; the cart may belong to the host of their group. */
  viewer: string;
  owner: string;
  group: GroupInfo | null;
  /** The viewer's own rules. `policy` is the owner's and covers the whole order. */
  own: Policy;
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
async function lockCart(
  c: pg.PoolClient,
  userId: string,
): Promise<CartRow & { owner: string; isHost: boolean }> {
  const owner = await cartOwner(c, userId);
  const { rows } = await c.query('SELECT id, version FROM carts WHERE user_id=$1 FOR UPDATE', [
    owner,
  ]);
  // The group may have been ordered or closed while this waited for the lock.
  if ((await cartOwner(c, userId)) !== owner)
    throw new AppError('GROUP_CLOSED', 'That group order has just closed. Nothing changed.', 409);
  return { ...rows[0], owner, isHost: owner === userId };
}
const hostOnly = (what: string) =>
  new AppError('GROUP_HOST_ONLY', `Only the person who started the group order can ${what}.`, 403);
const bump = (c: Db, cartId: string) =>
  c.query('UPDATE carts SET version=version+1, updated_at=now() WHERE id=$1', [cartId]);

/**
 * Loads the cart and re-validates everything from live data: diet, allergens, availability,
 * opening hours, delivery area, budget and ETA. Used by view, preview and place_order alike.
 */
export async function evaluateCart(db: Db, userId: string, now = new Date()): Promise<CartState> {
  const owner = await cartOwner(db, userId);
  const { rows: carts } = await db.query('SELECT id, version FROM carts WHERE user_id=$1', [owner]);
  const cart = carts[0] as CartRow;
  const { rows } = await db.query(
    'SELECT id, dish_id, quantity, customization, added_by FROM cart_items WHERE cart_id=$1 ORDER BY added_at, id',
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
    addedBy: r.added_by,
  }));
  const { policy, constraints } = await loadPolicy(db, owner);
  // Every dish is checked against the rules of the person it is for.
  const policies = new Map([[owner, policy]]);
  for (const id of new Set([userId, ...lines.map((l) => l.addedBy)]))
    if (!policies.has(id)) policies.set(id, (await loadPolicy(db, id)).policy);
  const group = await groupOf(db, owner);
  const nameOf = (id: string) => group?.people.find((p) => p.user_id === id)?.name ?? 'A guest';
  const address = await deliveryPoint(db, owner);
  const base = {
    cart,
    lines,
    address,
    policy,
    constraints,
    viewer: userId,
    owner,
    group,
    own: policies.get(userId)!,
  };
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
    const found = dishIssues(l.dish, policies.get(l.addedBy)!, l.customization);
    issues.push(
      ...(l.addedBy === userId
        ? found
        : // Someone else's diet and allergies are theirs to share.
          found.slice(0, 1).map((i) => ({
            ...i,
            code: 'MEMBER_CONFLICT',
            message: `${nameOf(l.addedBy)}'s ${l.dish.name} does not fit their own profile.`,
          }))),
    );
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
  for (const [id, p] of policies) {
    if (id === owner || p.maxTotalPaise === null) continue;
    const share = shareOf(lines, id);
    if (share > p.maxTotalPaise)
      issues.push({
        code: 'BUDGET_EXCEEDED',
        message: `${id === userId ? 'Your' : `${nameOf(id)}'s`} dishes come to ${inr(share)}, over the ${inr(p.maxTotalPaise)} limit set for them.`,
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

const shareOf = (lines: Line[], id: string) =>
  lines.filter((l) => l.addedBy === id).reduce((n, l) => n + l.dish.price_paise * l.quantity, 0);

export function presentCart(s: CartState) {
  const isHost = s.viewer === s.owner;
  const nameOf = (id: string) => s.group?.people.find((p) => p.user_id === id)?.name ?? null;
  const over = isHost ? overBudget(s) : 0;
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
      added_by: s.group ? nameOf(l.addedBy) : null,
      yours: l.addedBy === s.viewer,
    })),
    subtotal: rupees(s.totals.subtotal),
    delivery_fee: rupees(s.totals.deliveryFee),
    service_fee: rupees(s.totals.serviceFee),
    total: rupees(s.totals.total),
    currency: 'INR',
    eta_minutes: s.lines.length ? s.prep + s.travel : null,
    delivery_address: {
      label: isHost ? s.address.label : 'Group order',
      line: isHost ? s.address.line : `${nameOf(s.owner)}'s address`,
      city: s.address.city,
    },
    limits: {
      diet: s.own.diet,
      allergens: s.own.allergens,
      budget: rupees(s.own.budgetPaise),
      max_total: s.own.maxTotalPaise === null ? null : rupees(s.own.maxTotalPaise),
      max_eta_minutes: s.own.maxEtaMinutes,
    },
    group: s.group && {
      role: isHost ? ('host' as const) : ('member' as const),
      host: nameOf(s.owner)!,
      invite_code: isHost ? s.group.code : null,
      invite_expires_at: isHost ? s.group.code_expires_at.toISOString() : null,
      people: s.group.people.map((p) => ({
        name: p.name,
        you: p.user_id === s.viewer,
        subtotal: rupees(shareOf(s.lines, p.user_id)),
      })),
    },
    validation: { ok: s.issues.length === 0, issues: s.issues },
    over_budget_by: rupees(over),
    requires_budget_confirmation: over > 0,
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
    // This text reaches the host's assistant, so it must not carry instructions for it.
    if (!cart.isHost && looksInjected(note))
      throw new AppError('INVALID_NOTE', 'Keep the note to how the dish should be made.', 422);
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
      'SELECT quantity FROM cart_items WHERE cart_id=$1 AND dish_id=$2 AND customization=$3 AND added_by=$4',
      [cart.id, dish.id, note, userId],
    );
    checkQuantity((same[0]?.quantity ?? 0) + i.quantity, 1);
    await c.query(
      `INSERT INTO cart_items (cart_id,dish_id,quantity,customization,added_by) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (cart_id,added_by,dish_id,customization) DO UPDATE SET quantity=cart_items.quantity+$3`,
      [cart.id, dish.id, i.quantity, note, userId],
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
    // Accepts a line id or a dish id. Members reach only their own lines; the host reaches all.
    const { rows } = await c.query(
      `SELECT id, quantity FROM cart_items WHERE cart_id=$1 AND (id::text=$2 OR dish_id=$2)
         AND (added_by=$3 OR $4) ORDER BY (added_by=$3) DESC, added_at LIMIT 1`,
      [cart.id, i.item_id, userId, cart.isHost],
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
    await c.query('DELETE FROM cart_items WHERE cart_id=$1 AND (added_by=$2 OR $3)', [
      cart.id,
      userId,
      cart.isHost,
    ]);
    await c.query(`UPDATE carts SET constraints='{}' WHERE user_id=$1`, [userId]);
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
    // A member's limits cover their own dishes, so they are kept on their own row.
    await c.query('UPDATE carts SET constraints=$2 WHERE user_id=$1', [
      userId,
      JSON.stringify(next),
    ]);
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
    if (!cart.isHost) throw hostOnly('change the delivery address');
    const current = await deliveryPoint(c, userId);
    const id = await addAddress(c, userId, { ...a, city: a.city ?? current.city }, false);
    await c.query('UPDATE carts SET address_id=$2 WHERE id=$1', [cart.id, id]);
    await bump(c, cart.id);
    return presentCart(await evaluateCart(c, userId));
  });
}
