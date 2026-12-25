import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readDataset } from '../../src/ingest/dataset.js';
import { convert, parseCsv, type SourceFiles } from '../../src/ingest/official.js';

type Row = Record<string, unknown>;
const { files } = await readDataset();
const restaurants = JSON.parse(files['restaurants.json']) as Row[];
const dishes = JSON.parse(files['dishes.json']) as Row[];

/** The real files with some JSON rows changed, so each check meets one realistic fault. */
function broken(edit: { r?: (rows: Row[]) => void; d?: (rows: Row[]) => void }): SourceFiles {
  const [r, d] = [structuredClone(restaurants), structuredClone(dishes)];
  edit.r?.(r);
  edit.d?.(d);
  return { ...files, 'restaurants.json': JSON.stringify(r), 'dishes.json': JSON.stringify(d) };
}
const rejectedIds = (x: ReturnType<typeof convert>) =>
  x.report.rejected.map((r) => `${r.file}:${r.id}`);

describe('official dataset conversion', () => {
  it('keeps every record and its original', () => {
    const x = convert(files);
    expect([x.restaurants.length, x.dishes.length, x.report.rejected.length]).toEqual([
      120, 3000, 0,
    ]);
    expect(x.dishes.find((d) => d.id === 'D0001')!.source).toEqual(dishes[0]);
  });
  it.each<[string, (d: Row) => void]>([
    ['a text price', (d) => (d.price = 'free')],
    ['a negative price', (d) => (d.price = -5)],
    ['an unknown diet label', (d) => (d.veg_type = 'plant')],
    ['a missing name', (d) => delete d.name],
    ['missing allergen data', (d) => delete d.allergens],
    ['a restaurant that does not exist', (d) => (d.restaurant_id = 'R999')],
  ])('rejects a dish with %s and keeps the rest', (_name, spoil) => {
    const x = convert(broken({ d: (rows) => spoil(rows[0]!) }));
    expect(rejectedIds(x)).toEqual(['dishes:D0001']);
    expect(x.dishes).toHaveLength(2999);
  });
  it('rejects a repeated id and keeps the first row', () => {
    const x = convert(broken({ d: (rows) => rows.push({ ...rows[0]!, name: 'Impostor' }) }));
    expect(x.dishes.filter((d) => d.id === 'D0001').map((d) => d.name)).toEqual([dishes[0]!.name]);
    expect(rejectedIds(x)).toEqual(['dishes:D0001']);
  });
  it('rejects a restaurant in an unknown city together with its dishes', () => {
    const x = convert(broken({ r: (rows) => (rows[0]!.city = 'Atlantis') }));
    expect(x.restaurants).toHaveLength(119);
    expect(x.dishes.some((d) => d.restaurantId === 'R001')).toBe(false);
    expect(x.report.rejected).toHaveLength(26);
  });
  it('never relaxes a label, and tightens one that contradicts the name', () => {
    const x = convert(
      broken({
        d: (rows) =>
          Object.assign(rows[0]!, { name: 'Chicken Peanut Fry', veg_type: 'veg', allergens: [] }),
      }),
    );
    const d = x.dishes.find((y) => y.id === 'D0001')!;
    expect(d.diet).toBe('nonveg');
    expect([...d.declared, ...d.inferred]).toContain('peanut');
  });
  it('reports rows where the CSV and the JSON disagree', () => {
    const x = convert(broken({ d: (rows) => (rows[3]!.price = 1) }));
    expect(JSON.stringify(x.report)).toContain('D0004');
  });
  it('refuses an archive whose checksum is wrong', async () => {
    const zip = path.join(await mkdtemp(path.join(tmpdir(), 'twiggy-')), 'bad.zip');
    await writeFile(zip, 'not the dataset');
    await expect(readDataset(zip)).rejects.toThrow(/checksum|SHA-256/i);
  });
  it('parses quoted CSV fields', () => {
    expect(parseCsv('a,b\n"x, ""y""",2\r\n')).toEqual([{ a: 'x, "y"', b: '2' }]);
  });
});
