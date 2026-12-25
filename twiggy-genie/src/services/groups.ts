import { randomInt } from 'node:crypto';
import type pg from 'pg';
import { tx, type Db } from '../db.js';
import { looksInjected } from '../domain/injection.js';
import { AppError } from '../errors.js';

/** No 0/O or 1/I, so a code can be read out loud. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_MEMBERS = 9;

/** Whose cart this user's actions apply to: the host's while in a group, otherwise their own. */
export async function cartOwner(db: Db, userId: string): Promise<string> {
  const { rows } = await db.query(
    'SELECT g.owner_id FROM group_members m JOIN group_orders g ON g.id=m.group_id WHERE m.user_id=$1',
    [userId],
  );
  return (rows[0]?.owner_id as string | undefined) ?? userId;
}

/** Names come from other users and reach the host's assistant, so they get the same check as menus. */
export const safeName = (name: string) =>
  looksInjected(name) ? 'Guest' : name.replace(/\s+/g, ' ').slice(0, 40);

export interface GroupInfo {
  id: string;
  owner_id: string;
  code: string;
  code_expires_at: Date;
  people: { user_id: string; name: string }[];
}
export async function groupOf(db: Db, ownerId: string): Promise<GroupInfo | null> {
  const { rows } = await db.query('SELECT * FROM group_orders WHERE owner_id=$1', [ownerId]);
  if (!rows[0]) return null;
  const { rows: people } = await db.query(
    `SELECT u.id AS user_id, u.name FROM users u LEFT JOIN group_members m ON m.user_id=u.id
      WHERE u.id=$1 OR m.group_id=$2 ORDER BY (u.id=$1) DESC, m.joined_at, u.id`,
    [ownerId, rows[0].id],
  );
  return {
    ...rows[0],
    people: people.map((p) => ({ user_id: p.user_id, name: safeName(p.name) })),
  };
}

const bumpCart = (c: Db, ownerId: string) =>
  c.query('UPDATE carts SET version=version+1, updated_at=now() WHERE user_id=$1', [ownerId]);

export async function startGroup(pool: pg.Pool, userId: string) {
  await tx(pool, async (c) => {
    await c.query('SELECT 1 FROM carts WHERE user_id=$1 FOR UPDATE', [userId]);
    if ((await cartOwner(c, userId)) !== userId)
      throw new AppError(
        'ALREADY_IN_GROUP',
        'You are already in a group order. Leave it first.',
        409,
      );
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    // Starting again renews the invitation and keeps the people who joined.
    await c.query(
      `INSERT INTO group_orders (owner_id, code, code_expires_at) VALUES ($1,$2, now() + interval '3 hours')
       ON CONFLICT (owner_id) DO UPDATE SET code=$2, code_expires_at=now() + interval '3 hours'`,
      [userId, code],
    );
    await bumpCart(c, userId);
  });
}

export async function joinGroup(pool: pg.Pool, userId: string, code: string) {
  await tx(pool, async (c) => {
    const { rows } = await c.query(
      'SELECT id, owner_id FROM group_orders WHERE code=$1 AND code_expires_at > now()',
      [code.replace(/[\s-]/g, '').toUpperCase()],
    );
    const group = rows[0];
    if (!group)
      throw new AppError(
        'GROUP_NOT_FOUND',
        'That group code is not valid or has expired. Ask the host for a new one.',
        404,
      );
    // The host's cart lock orders joining against placing and closing.
    await c.query('SELECT 1 FROM carts WHERE user_id=$1 FOR UPDATE', [group.owner_id]);
    const { rows: state } = await c.query(
      `SELECT EXISTS (SELECT 1 FROM group_orders WHERE id=$1) AS open,
              (SELECT count(*)::int FROM group_members WHERE group_id=$1) AS size,
              (SELECT group_id FROM group_members WHERE user_id=$2) AS current,
              EXISTS (SELECT 1 FROM group_orders WHERE owner_id=$2) AS hosting`,
      [group.id, userId],
    );
    const s = state[0];
    if (!s.open) throw new AppError('GROUP_NOT_FOUND', 'That group order has just closed.', 404);
    if (group.owner_id === userId || s.current === group.id) return;
    if (s.hosting || s.current)
      throw new AppError(
        'ALREADY_IN_GROUP',
        'You are already in a group order. Leave it first.',
        409,
      );
    if (s.size >= MAX_MEMBERS)
      throw new AppError('GROUP_FULL', `A group order has at most ${MAX_MEMBERS + 1} people.`, 409);
    await c.query('INSERT INTO group_members (user_id, group_id) VALUES ($1,$2)', [
      userId,
      group.id,
    ]);
    await bumpCart(c, group.owner_id);
  });
}

/** A member leaves with their dishes. When the host does this, the group closes for everyone. */
export async function leaveGroup(pool: pg.Pool, userId: string) {
  await tx(pool, async (c) => {
    const owner = await cartOwner(c, userId);
    await c.query('SELECT 1 FROM carts WHERE user_id=$1 FOR UPDATE', [owner]);
    if (owner === userId) {
      const { rowCount } = await c.query('DELETE FROM group_orders WHERE owner_id=$1', [userId]);
      if (!rowCount)
        throw new AppError('NOT_IN_GROUP', 'You are not in a group order right now.', 409);
      await c.query(
        'DELETE FROM cart_items i USING carts c WHERE c.id=i.cart_id AND c.user_id=$1 AND i.added_by<>$1',
        [userId],
      );
    } else {
      await c.query('DELETE FROM group_members WHERE user_id=$1', [userId]);
      await c.query(
        'DELETE FROM cart_items i USING carts c WHERE c.id=i.cart_id AND c.user_id=$1 AND i.added_by=$2',
        [owner, userId],
      );
    }
    await bumpCart(c, owner);
  });
}
