import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type Server } from '../helpers.js';

let s: Server;
beforeAll(async () => void (s = await startServer()));
afterAll(() => s.stop());

const account = (email: string) => ({
  name: 'Asha',
  email,
  password: 'correct horse battery',
  diet: 'vegetarian',
  allergens: ['Groundnuts'],
  city: 'bangalore',
  budget: 700,
  address: '12 MG Road',
});

describe('signup, login and profile', () => {
  it('signs up, reads and updates a normalised profile', async () => {
    const { status, body } = await s.api('POST', '/api/auth/signup', {
      body: account('asha@example.com'),
    });
    expect(status).toBe(201);
    const p = await s.api('GET', '/api/profile', { token: body.token });
    expect(p.body).toMatchObject({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 700,
      address: { line: '12 MG Road' },
    });
    expect(JSON.stringify(p.body)).not.toMatch(/password|hash/);
    const u = await s.api('PATCH', '/api/profile', {
      token: body.token,
      body: { diet: 'jain', budget: 900, cuisines: ['Thai'], spice_level: 2 },
    });
    expect(u.body).toMatchObject({
      diet: 'jain',
      budget: 900,
      cuisines: ['Thai'],
      spice_level: 2,
      allergens: ['peanut'],
    });
    expect(
      (await s.api('PATCH', '/api/profile', { token: body.token, body: { status: 'admin' } }))
        .status,
    ).toBe(400);
  });
  it('stores an argon2id hash and only a hash of the session token', async () => {
    const { body } = await s.api('POST', '/api/auth/signup', { body: account('hash@example.com') });
    const u = await s.pool.query("SELECT password_hash FROM users WHERE email='hash@example.com'");
    expect(u.rows[0].password_hash).toMatch(/^\$argon2id\$/);
    const t = await s.pool.query(
      'SELECT count(*)::int n FROM sessions WHERE encode(token_hash,$$escape$$) = $1',
      [body.token],
    );
    expect(t.rows[0].n).toBe(0);
  });
  it('gives the same answer for a wrong password and an unknown account', async () => {
    await s.api('POST', '/api/auth/signup', { body: account('enum@example.com') });
    const a = await s.api('POST', '/api/auth/login', {
      body: { email: 'enum@example.com', password: 'nope' },
    });
    const b = await s.api('POST', '/api/auth/login', {
      body: { email: 'ghost@example.com', password: 'nope' },
    });
    expect([a.status, a.body]).toEqual([b.status, b.body]);
    expect(a.status).toBe(401);
    expect(
      (
        await s.api('POST', '/api/auth/login', {
          body: { email: 'ENUM@example.com', password: 'correct horse battery' },
        })
      ).status,
    ).toBe(200);
  });
  it('rejects a duplicate email in any letter case and weak input', async () => {
    await s.api('POST', '/api/auth/signup', { body: account('dup@example.com') });
    expect(
      (await s.api('POST', '/api/auth/signup', { body: account('DUP@example.com') })).status,
    ).toBe(409);
    for (const bad of [
      { password: 'short' },
      { email: 'nope' },
      { diet: 'paleo' },
      { city: 'Atlantis' },
      { budget: -1 },
    ]) {
      expect(
        (await s.api('POST', '/api/auth/signup', { body: { ...account('x@example.com'), ...bad } }))
          .status,
      ).toBe(400);
    }
  });
  it('locks an account after repeated failures, even for the right password', async () => {
    await s.api('POST', '/api/auth/signup', { body: account('lock@example.com') });
    for (let i = 0; i < 5; i++)
      await s.api('POST', '/api/auth/login', {
        body: { email: 'lock@example.com', password: 'bad' },
      });
    expect(
      (
        await s.api('POST', '/api/auth/login', {
          body: { email: 'lock@example.com', password: 'correct horse battery' },
        })
      ).status,
    ).toBe(401);
  });
  it('revokes on logout and rejects expired, malformed and missing tokens', async () => {
    const t1 = await s.evalToken();
    expect((await s.api('POST', '/api/auth/logout', { token: t1 })).status).toBe(204);
    const t2 = await s.evalToken();
    await s.pool.query(
      "UPDATE sessions SET expires_at=now()-interval '1 second' WHERE revoked_at IS NULL AND kind='eval'",
    );
    for (const token of [t1, t2, 'junk', undefined]) {
      expect((await s.api('GET', '/api/profile', token ? { token } : {})).status).toBe(401);
      const res = await fetch(`${s.url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: '{}',
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
    }
  });
  it('keeps the web token in an httpOnly cookie and blocks cross-site writes', async () => {
    const r = await s.api('POST', '/api/auth/signup', {
      body: account('web@example.com'),
      headers: { 'x-twiggy-client': 'web' },
    });
    expect(r.body.token).toBeUndefined();
    const raw = r.headers.get('set-cookie')!;
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/SameSite=Lax/i);
    const cookie = raw.split(';')[0]!;
    expect((await s.api('GET', '/api/profile', { headers: { cookie } })).status).toBe(200);
    expect(
      (
        await s.api('PATCH', '/api/profile', {
          headers: { cookie, origin: 'https://evil.example' },
          body: { budget: 5 },
        })
      ).status,
    ).toBe(403);
    expect(
      (await s.api('PATCH', '/api/profile', { headers: { cookie }, body: { budget: 5 } })).status,
    ).toBe(403);
    expect(
      (
        await s.api('PATCH', '/api/profile', {
          headers: { cookie, origin: s.url },
          body: { budget: 800 },
        })
      ).status,
    ).toBe(200);
  });
});

describe('POST /api/eval/token', () => {
  it('returns only a token, for a fresh isolated user each time', async () => {
    const body = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
    const [a, b] = [
      await s.api('POST', '/api/eval/token', { body }),
      await s.api('POST', '/api/eval/token', { body }),
    ];
    expect(a.status).toBe(200);
    expect(Object.keys(a.body)).toEqual(['token']);
    const ids = await Promise.all(
      [a, b].map(
        async (r) => (await s.api('GET', '/api/profile', { token: r.body.token })).body.user_id,
      ),
    );
    expect(ids[0]).not.toBe(ids[1]);
  });
  it.each(['veg', 'jain', 'eggetarian', 'nonveg'])('accepts diet %s', async (diet) => {
    const token = await s.evalToken({ diet });
    expect((await s.api('GET', '/api/profile', { token })).body.diet).toBe(diet);
  });
  it('rejects a malformed profile', async () => {
    for (const body of [
      {},
      { diet: 'veg' },
      { diet: 'x', city: 'Pune' },
      { diet: 'veg', city: 'Pune', budget: '500; DROP TABLE users' },
    ]) {
      expect((await s.api('POST', '/api/eval/token', { body })).status).toBe(400);
    }
  });
});

describe('rate limits cannot be dodged with made-up tokens', () => {
  let r: Server;
  beforeAll(async () => void (r = await startServer({ RATE_LIMIT_PER_MINUTE: '5' })));
  afterAll(() => r.stop());
  const fake = () => `twg_${randomBytes(32).toString('base64url')}`;
  it('counts evaluation tokens per address, whatever Authorization header is sent', async () => {
    const codes = [];
    for (let i = 0; i < 7; i++)
      codes.push(
        (
          await r.api('POST', '/api/eval/token', {
            token: fake(),
            body: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 },
          })
        ).status,
      );
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });
  it('does not let a client pick its own address behind a proxy', async () => {
    const p = await startServer({ RATE_LIMIT_PER_MINUTE: '3', TRUST_PROXY_HOPS: '1' });
    const from = async (xff: string) =>
      (
        await p.api('POST', '/api/eval/token', {
          headers: { 'x-forwarded-for': xff },
          body: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 },
        })
      ).status;
    // The proxy appends the real address last; everything before it is the client's own claim.
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push(await from(`10.0.0.${i}, 203.0.113.9`));
    expect(codes).toEqual([200, 200, 200, 429]);
    expect(await from('203.0.113.10')).toBe(200);
    await p.stop();
  });
  it('stops an address that keeps presenting invalid tokens, on the API and on MCP', async () => {
    const codes = new Set<number>();
    for (let i = 0; i < 30; i++)
      codes.add((await r.api('GET', '/api/cart', { token: fake() })).status);
    expect([...codes]).toEqual([401, 429]);
    expect((await r.api('POST', '/mcp', { token: fake(), body: {} })).status).toBe(429);
  });
});
