import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { LlmProvider } from '../src/agent/providers/types.js';
import { loadConfig, type Config } from '../src/config.js';
import { createPool, migrate } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import { enrich, loadCatalog } from '../src/ingest/catalog.js';
import * as fixture from './fixture.js';

export type Json = Record<string, unknown>;
// Responses are asserted field by field, so tests read them loosely.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Loose = any;

/** A real HTTP server on a real Postgres database, with the fixture catalog loaded fresh. */
export async function startServer(
  over: Partial<Record<keyof Config, string>> = {},
  provider: LlmProvider | null = null,
) {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ?? 'postgres://twiggy:twiggy@localhost:5432/twiggy_test',
    LOG_LEVEL: 'silent',
    AUTH_RATE_LIMIT_PER_MINUTE: '1000',
    RATE_LIMIT_PER_MINUTE: '10000',
    LIFECYCLE_SPEED: '1',
    GENIE_PROVIDER: 'rules',
    ...over,
  });
  // Each server gets its own database, so test files can run side by side.
  const name = `twiggy_test_${randomBytes(6).toString('hex')}`;
  const admin = createPool(config);
  await admin.query(`CREATE DATABASE ${name}`);
  const own = new URL(config.DATABASE_URL);
  own.pathname = `/${name}`;
  config.DATABASE_URL = own.href;
  const pool = createPool(config);
  await migrate(pool);
  await loadCatalog(pool, fixture.restaurants, fixture.dishes.map(enrich));
  const app = await buildApp(config, pool, provider);
  await app.listen({ port: Number(over.PORT ?? 0), host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  async function api(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) {
    const res = await fetch(url + path, {
      method,
      headers: {
        ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: (text ? JSON.parse(text) : null) as Loose,
    };
  }
  async function evalToken(profile: Json = {}): Promise<string> {
    const r = await api('POST', '/api/eval/token', {
      body: { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1000, ...profile },
    });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body.token;
  }
  const clients: Client[] = [];
  /** A genuine MCP SDK client over Streamable HTTP, exactly as an external assistant connects. */
  async function mcp(token: string) {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    clients.push(client);
    const call = async (name: string, args: Json = {}): Promise<Loose> => {
      const r = (await client.callTool({ name, arguments: args })) as Loose;
      if (!r.isError) return r.structuredContent;
      const text: string = r.content[0].text;
      return text.startsWith('{')
        ? JSON.parse(text)
        : { error: { code: 'PROTOCOL', message: text } };
    };
    return { client, call };
  }
  /** Talks to Genie over HTTP and keeps one conversation going. */
  async function chat(token: string) {
    const id = (await api('POST', '/api/genie/conversations', { token })).body.id as string;
    const say = async (text: string) =>
      (await api('POST', `/api/genie/conversations/${id}/messages`, { token, body: { text } }))
        .body as Loose;
    const cart = async () => (await api('GET', '/api/cart', { token })).body as Loose;
    const orders = async () => (await api('GET', '/api/orders', { token })).body.orders as Loose[];
    return { id, say, cart, orders };
  }
  const user = async (profile: Json = {}) => {
    const token = await evalToken(profile);
    return { token, ...(await mcp(token)) };
  };
  return {
    url,
    pool,
    app,
    config,
    api,
    evalToken,
    mcp,
    chat,
    user,
    stop: async () => {
      await Promise.all(clients.map((c) => c.close()));
      await app.close();
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}
export type Server = Awaited<ReturnType<typeof startServer>>;
