import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { buildApp } from '../../src/http/app.js';
import { startServer, type Server } from '../helpers.js';
import type { AddressInfo } from 'node:net';

/** The MCP server on its own process and port, sharing only the database with the main app. */
let mcp: Server;
let main: Awaited<ReturnType<typeof buildApp>>;
let url: string;
beforeAll(async () => {
  mcp = await startServer({ SERVE: 'mcp' });
  main = await buildApp(
    loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      GENIE_PROVIDER: 'rules',
      MCP_URL: `${mcp.url}/mcp`,
    }),
    mcp.pool,
  );
  await main.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(main.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await main.close();
  await mcp.stop();
});

it('serves only MCP and health when deployed alone, and Genie can use it from elsewhere', async () => {
  expect((await mcp.api('GET', '/health')).status).toBe(200);
  expect((await mcp.api('POST', '/api/eval/token', { body: {} })).status).toBe(404);
  const post = async (path: string, body: unknown, token = '') => {
    const r = await fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (await r.json()) as any;
  };
  const { token } = await post('/api/eval/token', {
    diet: 'veg',
    allergens: [],
    city: 'Bengaluru',
    budget: 500,
  });
  const { id } = await post('/api/genie/conversations', {}, token);
  const r = await post(
    `/api/genie/conversations/${id}/messages`,
    { text: 'order chole masala' },
    token,
  );
  expect(r.reply).toMatch(/I've added \*\*Chole Masala/);
});
