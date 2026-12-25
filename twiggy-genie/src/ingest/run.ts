import type pg from 'pg';
import { loadCatalog } from './catalog.js';
import { DATASET, readDataset } from './dataset.js';
import { convert } from './official.js';

/** Validates and loads the official dataset, and records the report with it. Safe to repeat. */
export async function ingestOfficial(pool: pg.Pool, opts: { enforceHours: boolean }) {
  const { sha256, files } = await readDataset();
  const { restaurants, dishes, report } = convert(files, opts);
  if (!restaurants.length || !dishes.length) throw new Error('The dataset has no usable records.');
  const loaded = await loadCatalog(pool, restaurants, dishes);
  await pool.query('INSERT INTO ingestion_runs (source_sha256, report) VALUES ($1,$2)', [
    sha256,
    JSON.stringify({ ...report, loaded }),
  ]);
  return { source: { url: DATASET.url, sha256 }, report, loaded };
}
export type IngestionResult = Awaited<ReturnType<typeof ingestOfficial>>;
