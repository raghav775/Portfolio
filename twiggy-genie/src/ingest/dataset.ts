import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

/** The official Twiggy Genie dataset, pinned by checksum so every environment loads the same bytes. */
export const DATASET = {
  url: 'https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip',
  sha256: 'c05d33d4d9099778d618b759b38c6c995690047e83b50cb12ba56ad35ce5c68f',
  files: ['restaurants.json', 'restaurants.csv', 'dishes.json', 'dishes.csv', 'intents.json'],
} as const;
type DatasetFile = (typeof DATASET.files)[number];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DATASET_ZIP = path.join(root, 'data', 'twiggy_genie_v1.zip');

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Reads the archive from disk, downloading it first when it is missing. The checksum is always verified. */
export async function readDataset(
  zip = DATASET_ZIP,
): Promise<{ sha256: string; files: Record<DatasetFile, string> }> {
  let bytes = await readFile(zip).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!bytes) {
    const res = await fetch(DATASET.url, { signal: AbortSignal.timeout(60_000) }).catch(
      (e: Error & { cause?: { code?: string } }) => {
        throw new Error(
          `Could not download the dataset (${e.cause?.code ?? e.message}). Behind a proxy, set NODE_USE_ENV_PROXY=1, or download ${DATASET.url} yourself and save it as ${zip}.`,
        );
      },
    );
    if (!res.ok) throw new Error(`Dataset download failed with HTTP ${res.status}.`);
    bytes = Buffer.from(await res.arrayBuffer());
    verify(bytes);
    // A read-only container can still ingest; it just downloads again next time.
    await mkdir(path.dirname(zip), { recursive: true })
      .then(() => writeFile(zip, bytes!))
      .catch(() => undefined);
  }
  verify(bytes);
  // Only the expected names are read and nothing is written, so archive paths cannot escape.
  const entries = unzipSync(bytes, {
    filter: (f) =>
      f.originalSize < 20_000_000 &&
      (DATASET.files as readonly string[]).includes(path.posix.basename(f.name)),
  });
  const files = Object.fromEntries(
    Object.entries(entries).map(([n, b]) => [path.posix.basename(n), new TextDecoder().decode(b)]),
  ) as Record<DatasetFile, string>;
  for (const f of DATASET.files)
    if (files[f] === undefined) throw new Error(`The dataset archive has no ${f}.`);
  return { sha256: sha256(bytes), files };
}
function verify(bytes: Uint8Array) {
  const got = sha256(bytes);
  if (got !== DATASET.sha256)
    throw new Error(`Dataset checksum mismatch: expected ${DATASET.sha256}, got ${got}.`);
}

export interface Intent {
  id: number;
  profile: { diet: string; allergens: string[]; city: string; budget?: number };
  text: string;
  expect: Record<string, unknown>;
}
export const readIntents = async (): Promise<Intent[]> =>
  JSON.parse((await readDataset()).files['intents.json']) as Intent[];
