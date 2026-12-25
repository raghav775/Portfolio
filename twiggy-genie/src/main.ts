import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { buildApp } from './http/app.js';
import { ingestOfficial } from './ingest/run.js';
import { runSimulator } from './services/orders.js';

const config = loadConfig();
const pool = createPool(config);
pool.on('error', (err) => console.error('idle database connection failed', err.message));
await migrate(pool);
if (config.SEED_ON_START && !(await pool.query('SELECT 1 FROM dishes LIMIT 1')).rowCount) {
  const { loaded } = await ingestOfficial(pool, { enforceHours: config.ENFORCE_OPEN_HOURS });
  console.log(`Loaded the catalogue: ${loaded.dishes.inserted} dishes.`);
}
const app = await buildApp(config, pool);

// Progress lives in the database, so missing a tick (or a restart) only delays it until the next one.
let running = false;
const timer = setInterval(() => {
  if (running || config.SERVE === 'mcp') return;
  running = true;
  runSimulator(pool, config.LIFECYCLE_SPEED)
    .catch((err) => app.log.error({ err }, 'order simulator pass failed'))
    .finally(() => (running = false));
}, 2000);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'shutting down');
  clearInterval(timer);
  setTimeout(() => process.exit(1), 10_000).unref();
  await app.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: config.PORT, host: config.HOST });
