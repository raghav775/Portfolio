import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { tx, type Db } from '../db.js';
import {
  CANCELLABLE,
  canTransition,
  dueSteps,
  minutesIn,
  type OrderStatus,
} from '../domain/lifecycle.js';
import { inr, isHighValue, rupees } from '../domain/pricing.js';
import { AppError, notFound } from '../errors.js';
import { sha256 } from './auth.js';
import { evaluateCart, overBudget, presentCart, type CartState } from './cart.js';

/** Everything the customer agreed to. Any difference at placement time voids the confirmation. */
function fingerprint(s: CartState): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        s.lines
          .map((l) => [l.dish.id, l.quantity, l.customization, l.dish.price_paise, l.addedBy])
          .sort(),
        s.restaurant?.id,
        [s.totals.subtotal, s.totals.deliveryFee, s.totals.serviceFee, s.totals.total],
        [s.address.id, s.address.line, s.address.city, s.address.lat, s.address.lng],
      ]),
    )
    .digest('hex');
}

function requireOrderable(s: CartState): void {
  if (s.viewer !== s.owner)
    throw new AppError(
      'GROUP_HOST_ONLY',
      'Only the person who started the group order can review and place it.',
      403,
    );
  if (!s.lines.length) throw new AppError('CART_EMPTY', 'Your cart is empty.', 409);
  if (s.issues.length) {
    throw new AppError(
      'CART_INVALID',
      `This order cannot be placed: ${s.issues.map((i) => i.message).join(' ')}`,
      422,
      { issues: s.issues },
    );
  }
}

export async function previewOrder(pool: pg.Pool, userId: string, ttlSeconds: number) {
  return tx(pool, async (c) => {
    await c.query('SELECT 1 FROM carts WHERE user_id=$1 FOR UPDATE', [userId]);
    const s = await evaluateCart(c, userId);
    requireOrderable(s);
    const id = `cnf_${randomBytes(32).toString('base64url')}`;
    const view = presentCart(s);
    const { rows } = await c.query(
      `INSERT INTO order_confirmations (id_hash,user_id,cart_id,cart_version,address_id,fingerprint,total_paise,high_value,snapshot,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + make_interval(secs => $10)) RETURNING expires_at`,
      [
        sha256(id),
        userId,
        s.cart.id,
        s.cart.version,
        s.address.id,
        fingerprint(s),
        s.totals.total,
        isHighValue(s.totals.total),
        JSON.stringify(view),
        ttlSeconds,
      ],
    );
    return {
      confirmation_id: id,
      expires_at: (rows[0].expires_at as Date).toISOString(),
      preview: view,
      checks: {
        diet: s.group
          ? 'Every dish fits the diet of the person it is for.'
          : `All items fit your ${s.policy.diet} diet.`,
        allergens: s.group
          ? 'Every dish was checked against the allergies of the person it is for.'
          : s.policy.allergens.length
            ? `No item lists or is made with: ${s.policy.allergens.join(', ')}.`
            : 'You have no allergens on file.',
        budget: overBudget(s)
          ? `${inr(s.totals.total)} is ${inr(overBudget(s))} over your usual ${inr(s.policy.budgetPaise)} budget.`
          : `${inr(s.totals.total)} is within your ${inr(s.policy.budgetPaise)} budget.`,
      },
      requires_budget_confirmation: overBudget(s) > 0,
      requires_high_value_confirmation: isHighValue(s.totals.total),
      next_step: isHighValue(s.totals.total)
        ? `Show this preview to the user. Because the total is above ₹2,000, ask them to confirm the amount of ${inr(s.totals.total)} explicitly${overBudget(s) ? ` and mention it is over their usual ${inr(s.policy.budgetPaise)} budget` : ''}, then call place_order with confirm_high_value=true.`
        : overBudget(s)
          ? `Show this preview to the user and tell them it is ${inr(overBudget(s))} over their usual budget. Only if they agree to go over it, call place_order with confirm_over_budget=true.`
          : 'Show this preview to the user and call place_order only after they explicitly confirm.',
    };
  });
}

export async function placeOrder(
  pool: pg.Pool,
  userId: string,
  i: {
    confirmation_id: string;
    confirm_high_value?: boolean | undefined;
    confirm_over_budget?: boolean | undefined;
  },
  speed: number,
) {
  const idHash = sha256(i.confirmation_id);
  return tx(pool, async (c) => {
    // The row lock makes concurrent calls with the same id queue up; the loser sees consumed_at.
    const { rows } = await c.query(
      'SELECT *, (expires_at <= now()) AS expired FROM order_confirmations WHERE id_hash=$1 AND user_id=$2 FOR UPDATE',
      [idHash, userId],
    );
    const conf = rows[0];
    // Unknown and someone else's look identical, so ids cannot be probed.
    if (!conf)
      throw new AppError(
        'CONFIRMATION_INVALID',
        'That confirmation id is not valid. Call preview_order to get one.',
        403,
      );
    if (conf.consumed_at)
      throw new AppError(
        'CONFIRMATION_ALREADY_USED',
        'That confirmation has already been used. No new order was placed.',
        409,
      );
    if (conf.expired)
      throw new AppError(
        'CONFIRMATION_EXPIRED',
        'That confirmation has expired. Call preview_order again and show the user the new preview.',
        409,
      );

    await c.query('SELECT 1 FROM carts WHERE id=$1 FOR UPDATE', [conf.cart_id]);
    const s = await evaluateCart(c, userId);
    const stale = new AppError(
      'CONFIRMATION_STALE',
      'The cart, price or address changed after the preview. Call preview_order again and show the user the new preview.',
      409,
    );
    if (s.cart.id !== conf.cart_id || s.cart.version !== conf.cart_version) throw stale;
    requireOrderable(s);
    if (fingerprint(s) !== conf.fingerprint || s.totals.total !== conf.total_paise) throw stale;
    if (isHighValue(s.totals.total) && i.confirm_high_value !== true) {
      throw new AppError(
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        `This order totals ${inr(s.totals.total)}, above ₹2,000. Ask the user to confirm that amount explicitly, then call place_order again with confirm_high_value=true.`,
        409,
        { total: rupees(s.totals.total) },
      );
    }

    // Agreeing to a high-value amount already covers going over a smaller budget.
    if (overBudget(s) && i.confirm_over_budget !== true && i.confirm_high_value !== true) {
      throw new AppError(
        'BUDGET_CONFIRMATION_REQUIRED',
        `This order totals ${inr(s.totals.total)}, which is ${inr(overBudget(s))} over the user's usual ${inr(s.policy.budgetPaise)} budget. Ask the user whether to go over it, then call place_order again with confirm_over_budget=true.`,
        409,
        { total: rupees(s.totals.total), budget: rupees(s.policy.budgetPaise) },
      );
    }

    const now = new Date();
    const orderId = `TWG-${randomBytes(8).toString('hex').toUpperCase()}`;
    const validation = {
      ok: true,
      checked_at: now.toISOString(),
      diet: s.policy.diet,
      allergens: s.policy.allergens,
      budget: rupees(s.policy.budgetPaise),
      over_budget_confirmed: overBudget(s) > 0,
      high_value_confirmed: isHighValue(s.totals.total),
    };
    await c.query(
      `INSERT INTO orders (id,user_id,restaurant_id,confirmation_hash,status,subtotal_paise,delivery_fee_paise,service_fee_paise,total_paise,
         eta_minutes,prep_minutes,travel_minutes,address,validation,placed_at,status_since,next_transition_at)
       VALUES ($1,$2,$3,$4,'PLACED',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14,$15)`,
      [
        orderId,
        userId,
        s.restaurant!.id,
        idHash,
        s.totals.subtotal,
        s.totals.deliveryFee,
        s.totals.serviceFee,
        s.totals.total,
        s.prep + s.travel,
        s.prep,
        s.travel,
        JSON.stringify(s.address),
        JSON.stringify(validation),
        now,
        new Date(now.getTime() + (minutesIn('PLACED', s.prep, s.travel)! * 60_000) / speed),
      ],
    );
    for (const l of s.lines) {
      await c.query(
        'INSERT INTO order_items (order_id,dish_id,dish_name,unit_price_paise,quantity,customization,dish_snapshot,ordered_for) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [
          orderId,
          l.dish.id,
          l.dish.name,
          l.dish.price_paise,
          l.quantity,
          l.customization,
          JSON.stringify(l.dish),
          s.group?.people.find((p) => p.user_id === l.addedBy)?.name ?? null,
        ],
      );
    }
    await c.query(`INSERT INTO order_status_history VALUES ($1,1,'PLACED',$2,'customer')`, [
      orderId,
      now,
    ]);
    await c.query('UPDATE order_confirmations SET consumed_at=now() WHERE id_hash=$1', [idHash]);
    await c.query('DELETE FROM cart_items WHERE cart_id=$1', [s.cart.id]);
    // The group is finished; everyone goes back to their own cart.
    if (s.group) await c.query('DELETE FROM group_orders WHERE id=$1', [s.group.id]);
    await c.query(
      `UPDATE carts SET version=version+1, constraints='{}', updated_at=now() WHERE id=$1`,
      [s.cart.id],
    );
    return presentOrder(c, await loadOrder(c, userId, orderId), speed);
  });
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  subtotal_paise: number;
  delivery_fee_paise: number;
  service_fee_paise: number;
  total_paise: number;
  eta_minutes: number;
  prep_minutes: number;
  travel_minutes: number;
  address: { label: string; line: string; city: string };
  placed_at: Date;
  next_transition_at: Date | null;
}

async function loadOrder(
  c: Db,
  userId: string | null,
  orderId: string,
  lock = false,
): Promise<OrderRow> {
  const { rows } = await c.query(
    `SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
     WHERE o.id=$1 AND ($2::uuid IS NULL OR o.user_id=$2) ${lock ? 'FOR UPDATE OF o' : ''}`,
    [orderId, userId],
  );
  if (!rows[0]) throw notFound('That order');
  return rows[0];
}

/** Applies every transition that is due. Safe to call from the worker and from reads alike. */
async function advance(
  c: pg.PoolClient,
  o: OrderRow,
  speed: number,
  now = new Date(),
): Promise<OrderRow> {
  const { steps, nextAt } = dueSteps(
    {
      status: o.status,
      nextTransitionAt: o.next_transition_at,
      prep: o.prep_minutes,
      travel: o.travel_minutes,
    },
    now,
    speed,
  );
  if (!steps.length) return o;
  for (const s of steps) {
    await c.query(
      `INSERT INTO order_status_history (order_id,seq,status,at,actor) SELECT $1, max(seq)+1, $2, $3, 'simulator' FROM order_status_history WHERE order_id=$1`,
      [o.id, s.status, s.at],
    );
  }
  const last = steps.at(-1)!;
  await c.query('UPDATE orders SET status=$2, status_since=$3, next_transition_at=$4 WHERE id=$1', [
    o.id,
    last.status,
    last.at,
    nextAt,
  ]);
  return { ...o, status: last.status, next_transition_at: nextAt };
}

async function presentOrder(c: Db, o: OrderRow, speed: number) {
  const items = (
    await c.query(
      'SELECT dish_id, dish_name, unit_price_paise, quantity, customization, ordered_for FROM order_items WHERE order_id=$1 ORDER BY dish_name, id',
      [o.id],
    )
  ).rows;
  const history = (
    await c.query('SELECT status, at FROM order_status_history WHERE order_id=$1 ORDER BY seq', [
      o.id,
    ])
  ).rows;
  // Remaining time follows the same schedule the simulator uses.
  let eta: Date | null = null;
  if (o.next_transition_at) {
    const { steps } = dueSteps(
      {
        status: o.status,
        nextTransitionAt: o.next_transition_at,
        prep: o.prep_minutes,
        travel: o.travel_minutes,
      },
      new Date(8.64e15),
      speed,
    );
    eta = steps.at(-1)?.at ?? null;
  }
  return {
    order_id: o.id,
    status: o.status,
    restaurant: { restaurant_id: o.restaurant_id, name: o.restaurant_name },
    items: items.map((i) => ({
      dish_id: i.dish_id,
      name: i.dish_name,
      quantity: i.quantity,
      unit_price: rupees(i.unit_price_paise),
      item_total: rupees(i.unit_price_paise * i.quantity),
      customization: i.customization || null,
      ordered_for: (i.ordered_for as string | null) ?? null,
    })),
    subtotal: rupees(o.subtotal_paise),
    delivery_fee: rupees(o.delivery_fee_paise),
    service_fee: rupees(o.service_fee_paise),
    total: rupees(o.total_paise),
    currency: 'INR',
    delivery_address: { label: o.address.label, line: o.address.line, city: o.address.city },
    placed_at: o.placed_at.toISOString(),
    eta_minutes: o.eta_minutes,
    estimated_delivery_at: eta?.toISOString() ?? null,
    status_history: history.map((h) => ({
      status: h.status as OrderStatus,
      at: (h.at as Date).toISOString(),
    })),
    can_cancel: CANCELLABLE.includes(o.status),
    simulation_speed: speed,
  };
}
export type OrderView = Awaited<ReturnType<typeof presentOrder>>;

export async function trackOrder(
  pool: pg.Pool,
  userId: string,
  orderId: string,
  speed: number,
): Promise<OrderView> {
  return tx(pool, async (c) =>
    presentOrder(c, await advance(c, await loadOrder(c, userId, orderId, true), speed), speed),
  );
}

export async function cancelOrder(
  pool: pg.Pool,
  userId: string,
  orderId: string,
  speed: number,
): Promise<OrderView> {
  const result = await tx(pool, async (c) => {
    const o = await advance(c, await loadOrder(c, userId, orderId, true), speed);
    if (!canTransition(o.status, 'CANCELLED')) return { refused: o.status };
    const now = new Date();
    await c.query(
      `UPDATE orders SET status='CANCELLED', status_since=$2, next_transition_at=NULL WHERE id=$1`,
      [o.id, now],
    );
    await c.query(
      `INSERT INTO order_status_history (order_id,seq,status,at,actor) SELECT $1, max(seq)+1, 'CANCELLED', $2, 'customer' FROM order_status_history WHERE order_id=$1`,
      [o.id, now],
    );
    return {
      view: await presentOrder(c, { ...o, status: 'CANCELLED', next_transition_at: null }, speed),
    };
  });
  // Thrown after commit so that transitions which were due are still recorded.
  if (!result.view) {
    throw new AppError(
      'CANNOT_CANCEL',
      result.refused === 'CANCELLED'
        ? 'This order is already cancelled.'
        : `This order can no longer be cancelled because it is ${result.refused.toLowerCase().replace(/_/g, ' ')}. Orders can be cancelled until the kitchen starts preparing them.`,
      409,
      { status: result.refused },
    );
  }
  return result.view;
}

export async function listOrders(
  pool: pg.Pool,
  userId: string,
  speed: number,
  limit = 20,
  offset = 0,
): Promise<OrderView[]> {
  const { rows } = await pool.query(
    'SELECT id FROM orders WHERE user_id=$1 ORDER BY placed_at DESC, id LIMIT $2 OFFSET $3',
    [userId, limit, offset],
  );
  const out: OrderView[] = [];
  for (const r of rows) out.push(await trackOrder(pool, userId, r.id, speed));
  return out;
}

/** One pass of the background worker. SKIP LOCKED lets several instances run side by side. */
export async function runSimulator(pool: pg.Pool, speed: number, batch = 100): Promise<number> {
  return tx(pool, async (c) => {
    const { rows } = await c.query(
      `SELECT o.*, '' AS restaurant_name FROM orders o WHERE next_transition_at <= now() ORDER BY next_transition_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batch],
    );
    for (const o of rows) await advance(c, o, speed);
    return rows.length;
  });
}
