import { z } from 'zod';

const flag = (def: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(def)
    .transform((v) => v === 'true');

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().default('postgres://twiggy:twiggy@localhost:5432/twiggy'),
  DATABASE_SSL: flag('false'),
  DB_POOL_MAX: z.coerce.number().int().min(1).default(10),
  /** Comma-separated extra origins allowed to use cookie auth. Same-origin always works. */
  ALLOWED_ORIGINS: z.string().default(''),
  /** Reverse proxies in front of the app. Exactly this many X-Forwarded-For hops are believed. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /** Off unless explicitly enabled in production; on elsewhere. */
  EVAL_TOKEN_ENABLED: z.enum(['true', 'false']).optional(),
  /** When set, POST /api/eval/token requires a matching x-eval-secret header. */
  EVAL_TOKEN_SECRET: z.string().min(16).optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(600),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(20),
  CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(1).default(600),
  /** Simulated kitchen/rider time runs this many times faster than real time. */
  LIFECYCLE_SPEED: z.coerce.number().positive().default(10),
  /** Applied at ingestion. Off: the dataset's is_open flag alone decides whether a restaurant takes orders. */
  ENFORCE_OPEN_HOURS: flag('false'),
  /** Load the official dataset at start-up when the catalogue is empty. Useful on hosts without a shell. */
  SEED_ON_START: flag('false'),
  /** all: API, web app, Genie and MCP in one process. mcp: only the MCP endpoint, to scale it on its own. */
  SERVE: z.enum(['all', 'mcp']).default('all'),
  /** MCP endpoint Genie connects to. Defaults to this same process. */
  MCP_URL: z.url({ protocol: /^https?$/ }).optional(),
  GENIE_PROVIDER: z.enum(['auto', 'anthropic', 'rules']).default('auto'),
  ANTHROPIC_API_KEY: z.string().optional(),
  GENIE_MODEL: z.string().default('claude-opus-5-6'),
  GENIE_EFFORT: z.enum(['low', 'medium', 'high']).default('medium'),
  GENIE_MAX_TOOL_CALLS: z.coerce.number().int().min(1).default(16),
  GENIE_TIMEOUT_MS: z.coerce.number().int().default(90_000),
  LOG_LEVEL: z.string().default('info'),
});

export type Config = z.infer<typeof Env> & { evalTokenEnabled: boolean };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  return {
    ...c,
    evalTokenEnabled: c.EVAL_TOKEN_ENABLED
      ? c.EVAL_TOKEN_ENABLED === 'true'
      : c.NODE_ENV !== 'production',
  };
}
