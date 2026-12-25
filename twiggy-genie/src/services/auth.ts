import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import type pg from 'pg';
import { z } from 'zod';
import { tx, type Db } from '../db.js';
import { normalizeAllergens } from '../domain/allergens.js';
import { normalizeDiet, type Diet } from '../domain/diet.js';
import { cityCentre, normalizeCity } from '../domain/geo.js';
import { rupees, toPaise } from '../domain/pricing.js';
import { AppError } from '../errors.js';

export const sha256 = (s: string) => createHash('sha256').update(s).digest();

const DietField = z.string().transform((v, ctx): Diet => {
  const d = normalizeDiet(v);
  if (d) return d;
  ctx.addIssue({ code: 'custom', message: 'diet must be one of veg, jain, eggetarian, nonveg' });
  return z.NEVER;
});
const CityField = z.string().transform((v, ctx) => {
  const c = normalizeCity(v);
  if (c) return c;
  ctx.addIssue({ code: 'custom', message: 'city is not one Twiggy knows' });
  return z.NEVER;
});
const AllergensField = z.array(z.string().max(60)).max(30).transform(normalizeAllergens);
const BudgetField = z.number().positive().max(100_000);

export const ProfileInput = z.object({
  diet: DietField,
  allergens: AllergensField.default([]),
  city: CityField,
  budget: BudgetField.default(500),
});
export const ProfilePatch = z
  .object({
    name: z.string().trim().min(1).max(80),
    diet: DietField,
    allergens: AllergensField,
    city: CityField,
    budget: BudgetField,
    cuisines: z.array(z.string().trim().min(1).max(40)).max(20),
    spice_level: z.number().int().min(0).max(5).nullable(),
    remember_orders: z.boolean(),
  })
  .partial()
  .strict();
export const SignupInput = ProfileInput.extend({
  name: z.string().trim().min(1).max(80),
  email: z.email().max(254),
  password: z.string().min(10, 'password must be at least 10 characters').max(200),
  address: z.string().trim().min(3).max(200).optional(),
});
export const LoginInput = z.object({ email: z.string().max(254), password: z.string().max(200) });

export interface Profile {
  user_id: string;
  name: string;
  email: string;
  status: string;
  city: string;
  diet: Diet;
  allergens: string[];
  budget: number;
  cuisines: string[];
  spice_level: number | null;
  remember_orders: boolean;
  address: { id: string; label: string; line: string; city: string } | null;
}

type SessionKind = 'web' | 'api' | 'eval';
const TTL_HOURS: Record<SessionKind, number> = { web: 24 * 7, api: 24 * 30, eval: 24 };

/** Tokens are 256-bit random values; only their SHA-256 is stored. */
export async function createSession(db: Db, userId: string, kind: SessionKind) {
  const token = `twg_${randomBytes(32).toString('base64url')}`;
  const { rows } = await db.query(
    `INSERT INTO sessions (token_hash,user_id,kind,expires_at) VALUES ($1,$2,$3, now() + make_interval(hours => $4)) RETURNING expires_at`,
    [sha256(token), userId, kind, TTL_HOURS[kind]],
  );
  return { token, expiresAt: rows[0].expires_at as Date };
}

export async function authenticate(
  db: Db,
  token: string | undefined,
): Promise<{ userId: string; sessionId: string }> {
  const fail = () => new AppError('UNAUTHENTICATED', 'A valid bearer token is required.', 401);
  if (!token || !/^twg_[\w-]{43}$/.test(token)) throw fail();
  const { rows } = await db.query(
    `SELECT s.id, s.user_id FROM sessions s JOIN users u ON u.id=s.user_id
     WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status='active'`,
    [sha256(token)],
  );
  if (!rows[0]) throw fail();
  return { userId: rows[0].user_id, sessionId: rows[0].id };
}

export async function revokeSession(db: Db, sessionId: string) {
  await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL', [
    sessionId,
  ]);
}
export async function revokeAllSessions(db: Db, userId: string) {
  await db.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [
    userId,
  ]);
}

async function createUser(
  c: pg.PoolClient,
  u: {
    email: string;
    name: string;
    passwordHash: string | null;
    isEval: boolean;
    address?: string | undefined;
  },
  p: z.output<typeof ProfileInput>,
): Promise<string> {
  const { rows } = await c.query(
    `INSERT INTO users (email,name,password_hash,is_eval) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
    [u.email, u.name, u.passwordHash, u.isEval],
  );
  if (!rows[0])
    throw new AppError(
      'SIGNUP_FAILED',
      'We could not create an account with those details. Try logging in instead.',
      409,
    );
  const id = rows[0].id as string;
  await c.query(
    'INSERT INTO user_profiles (user_id,city,diet,allergens,budget_paise) VALUES ($1,$2,$3,$4,$5)',
    [id, p.city, p.diet, p.allergens, toPaise(p.budget)],
  );
  await c.query('INSERT INTO user_preferences (user_id) VALUES ($1)', [id]);
  await addAddress(
    c,
    id,
    { line: u.address ?? `City centre, ${p.city}`, city: p.city, label: 'Home' },
    true,
  );
  await c.query('INSERT INTO carts (user_id) VALUES ($1)', [id]);
  return id;
}

export async function signup(
  pool: pg.Pool,
  input: z.output<typeof SignupInput>,
  kind: SessionKind,
) {
  const passwordHash = await hash(input.password);
  return tx(pool, async (c) => {
    const id = await createUser(
      c,
      {
        email: input.email.trim(),
        name: input.name,
        passwordHash,
        isEval: false,
        address: input.address,
      },
      input,
    );
    return { userId: id, ...(await createSession(c, id, kind)) };
  });
}

const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
const DUMMY_HASH = await hash(randomBytes(16).toString('hex'));

export async function login(pool: pg.Pool, input: z.output<typeof LoginInput>, kind: SessionKind) {
  const { rows } = await pool.query(
    `SELECT id, password_hash, (locked_until > now()) AS locked FROM users WHERE lower(email)=lower($1) AND status='active'`,
    [input.email.trim()],
  );
  const u = rows[0];
  // Always spend one hash verification, so timing does not reveal whether the account exists.
  const ok = await verify(u?.password_hash ?? DUMMY_HASH, input.password).catch(() => false);
  if (!u || u.locked || !u.password_hash || !ok) {
    if (u && !u.locked) {
      await pool.query(
        `UPDATE users SET failed_logins = CASE WHEN failed_logins+1 >= $2 THEN 0 ELSE failed_logins+1 END,
           locked_until = CASE WHEN failed_logins+1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END WHERE id=$1`,
        [u.id, MAX_FAILURES, LOCK_MINUTES],
      );
    }
    throw new AppError(
      'INVALID_CREDENTIALS',
      'Incorrect email or password, or the account is temporarily locked.',
      401,
    );
  }
  await pool.query('UPDATE users SET failed_logins=0, locked_until=NULL WHERE id=$1', [u.id]);
  return { userId: u.id as string, ...(await createSession(pool, u.id, kind)) };
}

/** Creates a fresh, isolated user per call. Evaluation users have no password and cannot log in. */
export async function createEvalUser(pool: pg.Pool, profile: z.output<typeof ProfileInput>) {
  return tx(pool, async (c) => {
    const id = await createUser(
      c,
      {
        email: `eval-${randomUUID()}@eval.invalid`,
        name: 'Evaluation user',
        passwordHash: null,
        isEval: true,
      },
      profile,
    );
    return { userId: id, ...(await createSession(c, id, 'eval')) };
  });
}

export async function getProfile(db: Db, userId: string): Promise<Profile> {
  const { rows } = await db.query(
    `SELECT u.id AS user_id, u.name, u.email, u.status, p.city, p.diet, p.allergens, p.budget_paise,
            f.cuisines, f.spice_level, f.remember_orders,
            (SELECT jsonb_build_object('id',a.id,'label',a.label,'line',a.line,'city',a.city) FROM addresses a
              WHERE a.user_id=u.id AND a.is_default) AS address
     FROM users u JOIN user_profiles p ON p.user_id=u.id JOIN user_preferences f ON f.user_id=u.id WHERE u.id=$1`,
    [userId],
  );
  const { budget_paise, ...r } = rows[0];
  return { ...r, budget: rupees(budget_paise) };
}

export async function updateProfile(
  pool: pg.Pool,
  userId: string,
  p: z.output<typeof ProfilePatch>,
): Promise<Profile> {
  return tx(pool, async (c) => {
    if (p.name !== undefined)
      await c.query('UPDATE users SET name=$2 WHERE id=$1', [userId, p.name]);
    await c.query(
      `UPDATE user_profiles SET city=coalesce($2,city), diet=coalesce($3,diet), allergens=coalesce($4,allergens),
         budget_paise=coalesce($5,budget_paise), updated_at=now() WHERE user_id=$1`,
      [
        userId,
        p.city ?? null,
        p.diet ?? null,
        p.allergens ?? null,
        p.budget === undefined ? null : toPaise(p.budget),
      ],
    );
    await c.query(
      `UPDATE user_preferences SET cuisines=coalesce($2,cuisines), spice_level=CASE WHEN $3 THEN $4 ELSE spice_level END,
         remember_orders=coalesce($5,remember_orders) WHERE user_id=$1`,
      [
        userId,
        p.cuisines ?? null,
        p.spice_level !== undefined,
        p.spice_level ?? null,
        p.remember_orders ?? null,
      ],
    );
    const profile = await getProfile(c, userId);
    if (p.city && profile.address?.city !== p.city) {
      await addAddress(
        c,
        userId,
        { line: `City centre, ${p.city}`, city: p.city, label: 'Home' },
        true,
      );
    }
    // A changed profile must invalidate any outstanding order preview.
    await c.query(
      'UPDATE carts SET version=version+1, address_id=NULL, updated_at=now() WHERE user_id=$1',
      [userId],
    );
    return getProfile(c, userId);
  });
}

export const AddressInput = z.object({
  line: z.string().trim().min(3).max(200),
  city: CityField.optional(),
  label: z.string().trim().min(1).max(30).default('Home'),
  lat: z.number().min(6).max(38).optional(),
  lng: z.number().min(68).max(98).optional(),
});

export async function addAddress(
  c: Db,
  userId: string,
  a: {
    line: string;
    city: string;
    label: string;
    lat?: number | undefined;
    lng?: number | undefined;
  },
  makeDefault: boolean,
): Promise<string> {
  const centre = cityCentre(a.city);
  if (!centre) throw new AppError('UNKNOWN_CITY', `Twiggy does not deliver in ${a.city}.`);
  const point = a.lat !== undefined && a.lng !== undefined ? { lat: a.lat, lng: a.lng } : centre;
  if (makeDefault)
    await c.query('UPDATE addresses SET is_default=false WHERE user_id=$1 AND is_default', [
      userId,
    ]);
  const { rows } = await c.query(
    'INSERT INTO addresses (user_id,label,line,city,lat,lng,is_default) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [userId, a.label, a.line, a.city, point.lat, point.lng, makeDefault],
  );
  return rows[0].id;
}
