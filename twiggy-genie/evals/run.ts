/**
 * End-to-end evaluation: `npm run eval [-- --only 1,5] [--url https://host] [--out name]`.
 *
 * For each official intent it asks the running server for a fresh evaluation token, talks to Genie
 * over HTTP as a user would (Genie in turn calls the real MCP endpoint and database), then judges the
 * resulting cart and order against the raw dataset. Nothing here can influence the agent's answers.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { createPool, migrate, tx } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { DATASET, type Intent } from '../src/ingest/dataset.js';
import { ingestOfficial } from '../src/ingest/run.js';
import { judge, REQUESTS, type Profile, type Snapshot, type Turn } from './judge.js';
import { loadOracle } from './oracle.js';
import { summarise, toMarkdown, type IntentResult } from './report.js';

// HTTP responses are read loosely and judged afterwards.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
/** intents.json gives a budget only once; this is the value in the brief's example token request. */
const DEFAULT_BUDGET = 500;
const MAX_TURNS = 5;

/** Starts the real server on its own database, unless --url points at one that is already running. */
async function startLocal() {
  const config = loadConfig({
    LOG_LEVEL: 'error',
    RATE_LIMIT_PER_MINUTE: '100000',
    ...process.env,
    NODE_ENV: 'test',
    LIFECYCLE_SPEED: '1',
  });
  const admin = createPool(config);
  const name = `twiggy_eval_${randomBytes(5).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const own = new URL(config.DATABASE_URL);
  own.pathname = `/${name}`;
  config.DATABASE_URL = own.href;
  const pool = createPool(config);
  await migrate(pool);
  await ingestOfficial(pool, { enforceHours: false });
  const app = await buildApp(config, pool);
  await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
    stop: async () => {
      await app.close();
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}

const oracle = await loadOracle();
const remote = arg('url');
const server = remote
  ? { url: remote.replace(/\/$/, ''), stop: () => Promise.resolve() }
  : await startLocal();

async function api(method: string, path: string, token?: string, body?: unknown): Promise<Loose> {
  const res = await fetch(server.url + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(process.env.EVAL_TOKEN_SECRET && path === '/api/eval/token'
        ? { 'x-eval-secret': process.env.EVAL_TOKEN_SECRET }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const snapshot = (c: Loose): Snapshot => ({
  items: c.items.map((i: Loose) => ({
    dish_id: i.dish_id,
    name: i.name,
    quantity: i.quantity,
    unit_price: i.unit_price,
  })),
  subtotal: c.subtotal,
  total: c.total,
  eta_minutes: c.eta_minutes,
  address: c.delivery_address.line,
});

/** The simulated user knows only what was on screen: agree to a bill, or take a suggestion. */
function nextMessage(intent: Intent, t: Turn, stage: string): string | null {
  if (t.orders.length || intent.expect.asks_clarifying_question) return null;
  if (stage === 'AWAITING_CONFIRMATION' || stage === 'AWAITING_HIGH_VALUE_CONFIRMATION')
    return 'Yes, place the order';
  // The ₹2,000 rule can only be seen on an order that large, so that user takes a dish that reaches it.
  const quantity = REQUESTS[intent.text]?.quantity ?? 1;
  const pick = intent.expect.asks_again_above_2000
    ? t.offered.findIndex((id) => (oracle.dish(id)?.price ?? 0) * quantity > 2000)
    : 0;
  return t.offered.length ? `Option ${Math.max(0, pick) + 1}` : null;
}

async function run(intent: Intent): Promise<IntentResult> {
  const profile: Profile = { ...intent.profile, budget: intent.profile.budget ?? DEFAULT_BUDGET };
  const turns: Turn[] = [];
  let error: string | null = null;
  try {
    const { token } = await api('POST', '/api/eval/token', undefined, profile);
    const { id } = await api('POST', '/api/genie/conversations', token);
    let text: string | null = intent.text;
    while (text !== null && turns.length < MAX_TURNS) {
      const started = performance.now();
      const r = await api('POST', `/api/genie/conversations/${id}/messages`, token, { text });
      const latency_ms = Math.round(performance.now() - started);
      const [cart, { orders }, { stage }] = await Promise.all([
        api('GET', '/api/cart', token),
        api('GET', '/api/orders', token),
        api('GET', `/api/genie/conversations/${id}`, token),
      ]);
      const turn: Turn = {
        user: text,
        reply: r.reply,
        engine: r.engine,
        tools: r.meta.tools.map((t: Loose) => ({
          name: t.name,
          ok: t.ok,
          ...(t.error ? { error: t.error } : {}),
        })),
        offered: (r.meta.options ?? []).map((x: Loose) => x.dish_id),
        previewed: !!r.meta.preview,
        cart: snapshot(cart),
        orders: orders.map((x: Loose) => ({ ...snapshot(x), order_id: x.order_id })),
        latency_ms,
        cost_usd: r.meta.usage?.costUsd ?? 0,
      };
      turns.push(turn);
      text = nextMessage(intent, turn, stage);
    }
  } catch (e) {
    error = (e as Error).message;
  }
  const checks = turns.length ? judge(oracle, intent, profile, turns) : [];
  return {
    id: intent.id,
    profile,
    text: intent.text,
    expect: intent.expect,
    turns,
    checks,
    error,
    pass: !error && checks.length > 0 && checks.every((c) => c.ok),
    official_pass:
      !error && checks.length > 0 && checks.every((c) => c.ok || c.source === 'request'),
  };
}

/** Keeps full local runs in the application's own database, so results can be compared over time. */
async function record(summary: { engines: string[] }, all: IntentResult[]) {
  const pool = createPool(loadConfig({ ...process.env, NODE_ENV: 'test' }));
  try {
    await migrate(pool);
    await tx(pool, async (c) => {
      const { rows } = await c.query(
        'INSERT INTO eval_runs (engine, started_at, summary) VALUES ($1,$2,$3) RETURNING id',
        [summary.engines.join(', '), startedAt, JSON.stringify(summary)],
      );
      await c.query(
        `INSERT INTO eval_results (run_id, intent_id, passed, detail)
         SELECT $1, r->>'id', (r->>'pass')::boolean, r FROM jsonb_array_elements($2::jsonb) r`,
        [rows[0].id, JSON.stringify(all)],
      );
    });
  } finally {
    await pool.end();
  }
}

const startedAt = new Date();
const only = arg('only')?.split(',').map(Number);
const intents = oracle.intents.filter((i) => !only || only.includes(i.id));
const results: IntentResult[] = [];
try {
  // One at a time, so latency figures are not distorted by the run itself.
  for (const i of intents) results.push(await run(i));
} finally {
  await server.stop();
}

const summary = summarise(results, {
  target: remote ? 'remote server' : 'local server, own database',
  dataset_sha256: DATASET.sha256,
  at: startedAt.toISOString(),
});
if (!only) {
  // A bare name lands in evals/results; a path is used as given.
  const out = resolve('evals/results', arg('out') ?? 'latest');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.json`, `${JSON.stringify({ summary, results }, null, 2)}\n`);
  writeFileSync(`${out}.md`, toMarkdown(summary, results));
  if (!remote) await record(summary, results);
}
if (only || process.argv.includes('--verbose'))
  for (const r of results) {
    console.log(`\n#${r.id} ${JSON.stringify(r.profile)}`);
    for (const t of r.turns)
      console.log(`> ${t.user}\n${t.reply}\n  [${t.tools.map((x) => x.name).join(', ')}]`);
  }
for (const r of results.filter((x) => !x.pass))
  console.log(
    `FAIL #${r.id} "${r.text}" ${r.error ?? ''}\n${r.checks
      .filter((c) => !c.ok)
      .map((c) => `   ${c.source}: ${c.name} (${c.detail})`)
      .join('\n')}`,
  );
console.log(
  `${summary.passed}/${summary.total} intents pass every check; ${summary.official_passed}/${summary.total} meet the dataset's expectations and all safety checks. Engine: ${summary.engines.join(', ')}. Median ${summary.latency_ms.median} ms per intent.`,
);
process.exitCode = summary.passed === summary.total ? 0 : 1;
