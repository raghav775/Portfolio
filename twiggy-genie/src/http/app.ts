import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { createProvider, Genie } from '../agent/genie.js';
import type { LlmProvider } from '../agent/providers/types.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import { createMcpServer, toAppError } from '../mcp/server.js';
import {
  AddInput,
  JoinGroupInput,
  LimitsInput,
  MenuInput,
  PlaceInput,
  SearchInput,
  UpdateInput,
} from '../mcp/tools.js';
import * as auth from '../services/auth.js';
import * as cart from '../services/cart.js';
import * as groups from '../services/groups.js';
import * as catalog from '../services/catalog.js';
import * as orders from '../services/orders.js';

const COOKIE = 'twiggy_session';
declare module 'fastify' {
  interface FastifyRequest {
    session?: { userId: string; sessionId: string; token: string };
  }
}

const privateNet = new BlockList();
for (const [net, bits] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
] as const)
  privateNet.addSubnet(net, bits, 'ipv4');
privateNet.addAddress('::1', 'ipv6');
privateNet.addSubnet('fc00::', 7, 'ipv6');
privateNet.addSubnet('fe80::', 10, 'ipv6');
/**
 * Believes a fixed number of X-Forwarded-For hops, and only when the connection itself comes
 * from a private network, so someone reaching the app directly cannot invent an address.
 */
const trustedHops = (hops: number) =>
  hops === 0
    ? false
    : (address: string, hop: number) =>
        hop < hops && (hop > 0 || privateNet.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4'));

export async function buildApp(
  config: Config,
  pool: pg.Pool,
  provider: LlmProvider | null = createProvider(config),
) {
  const prod = config.NODE_ENV === 'production';
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      redact: ['req.headers.authorization', 'req.headers.cookie'],
    },
    trustProxy: trustedHops(config.TRUST_PROXY_HOPS),
    bodyLimit: 256 * 1024,
    requestTimeout: 0,
  });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: prod ? [] : null,
      },
    },
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_PER_MINUTE,
    timeWindow: '1 minute',
    // Per token when there is one, so clients behind one address do not starve each other.
    keyGenerator: (req) => tokenOf(req) ?? req.ip,
    errorResponseBuilder: (_req, ctx) =>
      new AppError('RATE_LIMITED', `Too many requests. Try again in ${ctx.after}.`, 429),
  });

  app.setErrorHandler((e: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (
      !(e instanceof AppError) &&
      !(e instanceof z.ZodError) &&
      e.statusCode &&
      e.statusCode < 500
    ) {
      return reply.code(e.statusCode).send({
        error: { code: e.code ?? 'BAD_REQUEST', message: 'The request could not be read.' },
      });
    }
    const err = toAppError(e, req.log, req.url);
    return reply
      .code(err.httpStatus)
      .send({ error: { code: err.code, message: err.message, ...err.details } });
  });

  function tokenOf(req: FastifyRequest): string | undefined {
    return /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? req.cookies?.[COOKIE];
  }
  const allowedOrigins = new Set(
    config.ALLOWED_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  /** Cookie-authenticated writes must come from our own pages. Bearer tokens are not sent by browsers on their own. */
  function checkOrigin(req: FastifyRequest) {
    if (req.headers.authorization || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const { origin } = req.headers;
    const host = origin && URL.canParse(origin) ? new URL(origin).host : null;
    if (!origin || (host !== req.headers.host && !allowedOrigins.has(origin))) {
      throw new AppError('BAD_ORIGIN', 'This request did not come from Twiggy.', 403);
    }
  }
  /** The main limit is per token, so invented tokens are counted against the address that sends them. */
  const invalidTokens = app.createRateLimit({
    max: Math.max(5, Math.round(config.RATE_LIMIT_PER_MINUTE / 5)),
    timeWindow: '1 minute',
    keyGenerator: (req) => `invalid:${req.ip}`,
  });
  async function authenticate(req: FastifyRequest, token: string | undefined) {
    try {
      return await auth.authenticate(pool, token);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      const seen = await invalidTokens(req);
      if (!seen.isAllowed && seen.isExceeded)
        throw new AppError('RATE_LIMITED', 'Too many requests. Try again in a minute.', 429);
      throw e;
    }
  }
  async function requireUser(req: FastifyRequest) {
    const token = tokenOf(req);
    req.session = { ...(await authenticate(req, token)), token: token! };
    checkOrigin(req);
  }
  const uid = (req: FastifyRequest) => req.session!.userId;

  app.get('/health', { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'health check failed');
      return reply.code(503).send({ status: 'database unavailable' });
    }
  });

  // --- Remote MCP endpoint (Streamable HTTP, stateless) ----------------------
  app.post('/mcp', async (req, reply) => {
    let session;
    try {
      session = await authenticate(
        req,
        /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1],
      );
    } catch (e) {
      if (!(e instanceof AppError) || e.httpStatus !== 401) throw e;
      return reply
        .code(401)
        .header('WWW-Authenticate', 'Bearer realm="twiggy", error="invalid_token"')
        .send({ jsonrpc: '2.0', error: { code: -32001, message: e.message }, id: null });
    }
    const server = createMcpServer({ pool, userId: session.userId, config }, req.log);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    reply.hijack();
    // The cast works around an exactOptionalPropertyTypes mismatch inside the SDK's own types.
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  for (const method of ['GET', 'DELETE'] as const) {
    app.route({
      method,
      url: '/mcp',
      handler: async (_req, reply) =>
        reply
          .code(405)
          .header('Allow', 'POST')
          .send({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'This server is stateless; use POST.' },
            id: null,
          }),
    });
  }

  if (config.SERVE === 'mcp') return app;

  // --- Authentication -------------------------------------------------------
  const strict = {
    config: {
      rateLimit: {
        max: config.AUTH_RATE_LIMIT_PER_MINUTE,
        timeWindow: '1 minute',
        keyGenerator: (r: FastifyRequest) => r.ip,
      },
    },
  };
  const wantsCookie = (req: FastifyRequest) => req.headers['x-twiggy-client'] === 'web';
  function sendSession(
    req: FastifyRequest,
    reply: FastifyReply,
    s: { token: string; expiresAt: Date },
  ) {
    if (wantsCookie(req)) {
      // The web app never sees its token: JavaScript cannot read an httpOnly cookie.
      reply.setCookie(COOKIE, s.token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: prod,
        path: '/',
        expires: s.expiresAt,
      });
      return { expires_at: s.expiresAt };
    }
    return { token: s.token, expires_at: s.expiresAt };
  }
  app.post('/api/auth/signup', strict, async (req, reply) => {
    const s = await auth.signup(
      pool,
      auth.SignupInput.parse(req.body),
      wantsCookie(req) ? 'web' : 'api',
    );
    return reply.code(201).send(sendSession(req, reply, s));
  });
  app.post('/api/auth/login', strict, async (req, reply) =>
    sendSession(
      req,
      reply,
      await auth.login(pool, auth.LoginInput.parse(req.body), wantsCookie(req) ? 'web' : 'api'),
    ),
  );
  const perAddress = {
    config: { rateLimit: { keyGenerator: (r: FastifyRequest) => r.ip } },
  };
  app.post('/api/eval/token', perAddress, async (req, reply) => {
    if (!config.evalTokenEnabled) throw new AppError('NOT_FOUND', 'Not found.', 404);
    if (config.EVAL_TOKEN_SECRET) {
      const given = auth.sha256(String(req.headers['x-eval-secret'] ?? ''));
      if (!timingSafeEqual(given, auth.sha256(config.EVAL_TOKEN_SECRET))) {
        throw new AppError('UNAUTHENTICATED', 'A valid x-eval-secret header is required.', 401);
      }
    }
    const s = await auth.createEvalUser(pool, auth.ProfileInput.parse(req.body));
    return reply.code(200).send({ token: s.token });
  });

  // Genie is an ordinary MCP client: it uses the same endpoint and token as any other assistant.
  const mcpUrl = () => {
    if (config.MCP_URL) return config.MCP_URL;
    const a = app.server.address();
    return `http://127.0.0.1:${typeof a === 'object' && a ? a.port : config.PORT}/mcp`;
  };
  const genie = new Genie(pool, config, provider, mcpUrl, app.log);

  // --- Everything below needs a signed-in user -------------------------------
  await app.register(async (r) => {
    r.addHook('preHandler', requireUser);

    r.post('/api/auth/logout', async (req, reply) => {
      await auth.revokeSession(pool, req.session!.sessionId);
      return reply.clearCookie(COOKIE, { path: '/' }).code(204).send();
    });
    r.post('/api/auth/logout-all', async (req, reply) => {
      await auth.revokeAllSessions(pool, uid(req));
      return reply.clearCookie(COOKIE, { path: '/' }).code(204).send();
    });
    /** Issues a separate, revocable token for Claude Desktop, Cursor and other MCP clients. */
    r.post('/api/auth/tokens', async (req, reply) => {
      const s = await auth.createSession(pool, uid(req), 'api');
      return reply.code(201).send({ token: s.token, expires_at: s.expiresAt });
    });
    r.get('/api/profile', async (req) => auth.getProfile(pool, uid(req)));
    r.patch('/api/profile', async (req) =>
      auth.updateProfile(pool, uid(req), auth.ProfilePatch.parse(req.body)),
    );

    r.get('/api/facets', async () => catalog.facets(pool));
    r.get('/api/restaurants', async (req) =>
      catalog.search(pool, uid(req), SearchQuery.parse(req.query)),
    );
    r.get('/api/restaurants/:id/menu', async (req) => {
      const { restaurant_id, ...f } = MenuQuery.parse({
        ...(req.query as object),
        restaurant_id: (req.params as { id: string }).id,
      });
      return catalog.menu(pool, uid(req), restaurant_id, f);
    });

    r.get('/api/cart', async (req) => cart.viewCart(pool, uid(req)));
    r.delete('/api/cart', async (req) => cart.clearCart(pool, uid(req)));
    r.post('/api/cart/items', async (req) =>
      cart.addToCart(pool, uid(req), z.object(AddInput).strict().parse(req.body)),
    );
    r.patch('/api/cart/items/:id', async (req) =>
      cart.updateCartItem(
        pool,
        uid(req),
        z
          .object(UpdateInput)
          .strict()
          .parse({ ...(req.body as object), item_id: (req.params as { id: string }).id }),
      ),
    );
    r.delete('/api/cart/items/:id', async (req) =>
      cart.updateCartItem(pool, uid(req), {
        item_id: (req.params as { id: string }).id,
        quantity: 0,
      }),
    );
    r.put('/api/cart/limits', async (req) =>
      cart.setConstraints(pool, uid(req), z.object(LimitsInput).strict().parse(req.body)),
    );
    r.put('/api/cart/address', async (req) =>
      cart.setDeliveryAddress(pool, uid(req), auth.AddressInput.parse(req.body)),
    );

    const shared = async (req: FastifyRequest, change: Promise<void>) => {
      await change;
      return cart.viewCart(pool, uid(req));
    };
    r.post('/api/group', async (req) => shared(req, groups.startGroup(pool, uid(req))));
    r.post('/api/group/join', async (req) =>
      shared(
        req,
        groups.joinGroup(pool, uid(req), z.object(JoinGroupInput).strict().parse(req.body).code),
      ),
    );
    r.delete('/api/group', async (req) => shared(req, groups.leaveGroup(pool, uid(req))));

    r.post('/api/orders/preview', async (req) =>
      orders.previewOrder(pool, uid(req), config.CONFIRMATION_TTL_SECONDS),
    );
    r.post('/api/orders', async (req, reply) =>
      reply
        .code(201)
        .send(
          await orders.placeOrder(
            pool,
            uid(req),
            z.object(PlaceInput).strict().parse(req.body),
            config.LIFECYCLE_SPEED,
          ),
        ),
    );
    r.get('/api/orders', async (req) => {
      const q = z
        .object({
          limit: z.coerce.number().int().min(1).max(50).default(20),
          offset: z.coerce.number().int().min(0).default(0),
        })
        .parse(req.query);
      return {
        orders: await orders.listOrders(pool, uid(req), config.LIFECYCLE_SPEED, q.limit, q.offset),
      };
    });
    r.get('/api/orders/:id', async (req) =>
      orders.trackOrder(pool, uid(req), (req.params as { id: string }).id, config.LIFECYCLE_SPEED),
    );
    r.post('/api/orders/:id/cancel', async (req) =>
      orders.cancelOrder(pool, uid(req), (req.params as { id: string }).id, config.LIFECYCLE_SPEED),
    );
    r.get('/api/genie', async () => ({ engine: genie.engine }));
    r.get('/api/genie/conversations', async (req) => ({
      conversations: await genie.list(uid(req)),
    }));
    r.post('/api/genie/conversations', async (req, reply) =>
      reply.code(201).send(await genie.create(uid(req))),
    );
    r.get('/api/genie/conversations/:id', async (req) =>
      genie.messages(uid(req), z.uuid().parse((req.params as { id: string }).id)),
    );
    /** One chat turn. Streams events when the client accepts SSE, otherwise answers with JSON. */
    r.post('/api/genie/conversations/:id/messages', async (req, reply) => {
      const conversationId = z.uuid().parse((req.params as { id: string }).id);
      const { text } = z
        .object({ text: z.string().trim().min(1).max(2000) })
        .strict()
        .parse(req.body);
      const abort = new AbortController();
      const turn = {
        userId: uid(req),
        token: req.session!.token,
        conversationId,
        text,
        signal: abort.signal,
      };
      if (!req.headers.accept?.includes('text/event-stream'))
        return genie.turn({ ...turn, emit: () => undefined });
      const sse = openSse(reply);
      reply.raw.on('close', () => abort.abort());
      try {
        const { reply: message, meta } = await genie.turn({
          ...turn,
          emit: (e) => sse.send(e.type, e),
        });
        sse.send('done', { reply: message, meta });
      } catch (e) {
        if (!abort.signal.aborted) {
          const err = toAppError(e, req.log, 'genie');
          sse.send('error', { code: err.code, message: err.message });
        }
      }
      sse.end();
    });

    /** Live tracking over server-sent events; ends when the order does. */
    r.get('/api/orders/:id/events', async (req, reply) => {
      const id = (req.params as { id: string }).id;
      let view = await orders.trackOrder(pool, uid(req), id, config.LIFECYCLE_SPEED);
      const sse = openSse(reply);
      sse.send('order', view);
      while (!sse.closed && view.estimated_delivery_at) {
        await new Promise((ok) => setTimeout(ok, 1500));
        if (sse.closed) break;
        const before = view.status;
        view = await orders.trackOrder(pool, uid(req), id, config.LIFECYCLE_SPEED);
        if (view.status !== before) sse.send('order', view);
        else sse.ping();
      }
      sse.end();
    });
  });

  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/web');
  if (existsSync(webRoot)) await app.register(fastifyStatic, { root: webRoot });
  app.setNotFoundHandler(async (req, reply) => {
    if (existsSync(webRoot) && req.method === 'GET' && !/^\/(api|mcp)\b/.test(req.url))
      return reply.sendFile('index.html');
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
  });
  return app;
}

/** Query strings arrive as text; numbers, booleans and lists are converted, then validated by the tool schema. */
const fromQuery = <S extends z.ZodRawShape>(shape: S) =>
  z.preprocess((raw) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
      if (v === '') continue;
      if (k === 'allergens')
        out[k] = (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(','));
      else if (/^(max_|min_|limit$|offset$)/.test(k)) out[k] = Number(v);
      else if (v === 'true' || v === 'false') out[k] = v === 'true';
      else out[k] = v;
    }
    return out;
  }, z.object(shape).strict());
const SearchQuery = fromQuery({ ...SearchInput, include_closed: z.boolean().optional() });
const MenuQuery = fromQuery(MenuInput);

export function openSse(reply: FastifyReply) {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const state = {
    closed: false,
    send: (event: string, data: unknown) => {
      if (!state.closed) raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    ping: () => {
      if (!state.closed) raw.write(': ping\n\n');
    },
    end: () => {
      if (!state.closed) raw.end();
    },
  };
  raw.on('close', () => (state.closed = true));
  return state;
}
