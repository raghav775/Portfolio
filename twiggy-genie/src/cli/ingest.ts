import { writeFileSync } from 'node:fs';
import { loadConfig } from '../config.js';
import { createPool, migrate } from '../db.js';
import { renderIngestionReport } from '../ingest/report.js';
import { ingestOfficial } from '../ingest/run.js';

/** `ingest [--report <file.md>]`: migrates, then loads the official dataset. */
const config = loadConfig();
const pool = createPool(config);
await migrate(pool);
const result = await ingestOfficial(pool, { enforceHours: config.ENFORCE_OPEN_HOURS });
const at = process.argv.indexOf('--report');
const file = at > 0 ? process.argv[at + 1] : undefined;
if (file) writeFileSync(file, renderIngestionReport(result));

const { report, loaded } = result;
const line = (k: 'restaurants' | 'dishes') =>
  `${k}: read ${report.rows[k].read}, accepted ${report.rows[k].accepted}; ${loaded[k].inserted} new, ${loaded[k].updated} changed, ${loaded[k].unchanged} unchanged, ${loaded[k].retired} retired`;
console.log(line('restaurants'));
console.log(line('dishes'));
console.log(
  `rejected rows: ${report.rejected.length}; corrected labels: ${report.safety.corrected_labels.reduce((s, x) => s + x.rows, 0)}; descriptions withheld as instructions: ${report.safety.descriptions_withheld.length}`,
);
for (const r of report.rejected) console.log(`  rejected ${r.file} ${r.id}: ${r.reason}`);
if (file) console.log(`report written to ${file}`);
await pool.end();
