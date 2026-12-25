import { z } from 'zod';
import { normalizeAllergens } from '../domain/allergens.js';
import { normalizeCity } from '../domain/geo.js';
import { looksInjected } from '../domain/injection.js';
import { enrich, type CatalogDish, type CatalogRestaurant, type EnrichedDish } from './catalog.js';

/** Turns the official files into catalogue records. Bad rows are rejected with a reason, never repaired silently. */
const HHMM = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const RawRestaurant = z.strictObject({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  city: z.string().min(1),
  cuisine: z.string().trim().min(1),
  description: z.string(),
  lat: z.number().min(6).max(38),
  lng: z.number().min(68).max(98),
  rating: z.number().min(0).max(5),
  open_hours: z.string().regex(HHMM, 'must look like 10:00-23:00'),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
});
const RawDish = z.strictObject({
  id: z.string().min(1),
  restaurant_id: z.string().min(1),
  name: z.string().trim().min(1),
  veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(z.string().min(1)),
  price: z.number().positive().max(100_000),
  prep_minutes: z.number().int().min(0).max(240),
  rating: z.number().min(0).max(5),
});

type Row = Record<string, unknown>;
interface Rejected {
  file: string;
  id: string;
  reason: string;
}
const countBy = <T>(xs: readonly T[], key: (x: T) => string): Record<string, number> => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })));
};

/** Minimal RFC 4180 reader: quoted fields, doubled quotes, either line ending. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [[]];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') field += text[++i]!;
      else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      rows.at(-1)!.push(field);
      field = '';
    } else if (ch === '\n') {
      rows.at(-1)!.push(field);
      field = '';
      rows.push([]);
    } else if (ch !== '\r') field += ch;
  }
  if (field || rows.at(-1)!.length) rows.at(-1)!.push(field);
  const [head = [], ...body] = rows.filter((r) => r.length);
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}
const asCsv = (v: unknown): string =>
  Array.isArray(v)
    ? v.join(';')
    : typeof v === 'boolean'
      ? v
        ? 'True'
        : 'False'
      : String(v as string | number);

/** Rows whose CSV copy says something different from the JSON, compared value by value. */
function csvDifferences(json: Row[], csv: Record<string, string>[]): string[] {
  const other = new Map(csv.map((r) => [r.id, r]));
  const out = json
    .filter((r) => {
      const c = other.get(String(r.id));
      return (
        !c ||
        Object.entries(r).some(([k, v]) =>
          typeof v === 'number' ? Number(c[k]) !== v : c[k] !== asCsv(v),
        )
      );
    })
    .map((r) => String(r.id));
  const ids = new Set(json.map((r) => String(r.id)));
  return [...out, ...csv.map((r) => r.id ?? '').filter((id) => !ids.has(id))];
}
const missing = (rows: Row[]) => {
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return Object.fromEntries(
    keys
      .map((k) => [
        k,
        rows.filter((r) => r[k] === undefined || r[k] === null || r[k] === '').length,
      ])
      .filter(([, n]) => n),
  ) as Record<string, number>;
};

export interface SourceFiles {
  'restaurants.json': string;
  'restaurants.csv': string;
  'dishes.json': string;
  'dishes.csv': string;
}

export function convert(files: SourceFiles, opts: { enforceHours?: boolean } = {}) {
  const rawR = JSON.parse(files['restaurants.json']) as Row[];
  const rawD = JSON.parse(files['dishes.json']) as Row[];
  const rejected: Rejected[] = [];
  /** Validates rows and drops repeated ids, recording why. */
  function accept<T extends { id: string }>(file: string, rows: Row[], schema: z.ZodType<T>): T[] {
    const seen = new Set<string>();
    return rows.flatMap((row, i) => {
      const id = typeof row.id === 'string' ? row.id : `row ${i + 1}`;
      const r = schema.safeParse(row);
      const reason = !r.success
        ? r.error.issues.map((x) => `${x.path.join('.') || 'row'}: ${x.message}`).join('; ')
        : seen.has(id)
          ? 'duplicate id; the first record was kept'
          : null;
      if (reason !== null || !r.success) {
        rejected.push({ file, id, reason: reason ?? 'invalid' });
        return [];
      }
      seen.add(id);
      return [r.data];
    });
  }

  const restaurants: CatalogRestaurant[] = [];
  for (const r of accept('restaurants', rawR, RawRestaurant)) {
    const city = normalizeCity(r.city);
    if (!city) {
      rejected.push({ file: 'restaurants', id: r.id, reason: `unknown city "${r.city}"` });
      continue;
    }
    const [opens = '', closes = ''] = r.open_hours.split('-');
    restaurants.push({
      id: r.id,
      name: r.name,
      city,
      area: null,
      rating: r.rating,
      isOpen: r.is_open,
      hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, opens, closes })),
      listedHours: r.open_hours,
      enforceHours: opts.enforceHours ?? false,
      lat: r.lat,
      lng: r.lng,
      distanceKm: null,
      deliveryFeePaise: null,
      description: r.description || null,
      categories: [r.cuisine],
      source: r,
    });
  }
  const byId = new Map(restaurants.map((r) => [r.id, r]));
  const dishes: EnrichedDish[] = [];
  for (const d of accept('dishes', rawD, RawDish)) {
    const home = byId.get(d.restaurant_id);
    if (!home) {
      rejected.push({
        file: 'dishes',
        id: d.id,
        reason: `restaurant ${d.restaurant_id} does not exist or was rejected`,
      });
      continue;
    }
    const dish: CatalogDish = {
      id: d.id,
      restaurantId: d.restaurant_id,
      name: d.name,
      description: null,
      category: null,
      cuisine: home.categories[0] ?? null,
      pricePaise: Math.round(d.price * 100),
      diet: d.veg_type,
      jainOk: d.jain_friendly,
      spiceLevel: d.spice_level,
      prepMinutes: d.prep_minutes,
      rating: d.rating,
      isAvailable: true,
      allergens: d.allergens,
      ingredients: [],
      source: d,
    };
    dishes.push(enrich(dish));
  }

  const repeats = Object.values(countBy(dishes, (d) => `${d.restaurantId}|${d.name}`));
  const names = countBy(restaurants, (r) => r.name.toLowerCase());
  const baseName = (n: string) => n.replace(/ \((?:Regular|Large|Special|Combo)\)$/, '');
  const labels = new Map<string, Set<string>>();
  for (const d of dishes) {
    const set = labels.get(baseName(d.name)) ?? new Set();
    labels.set(baseName(d.name), set.add(`${d.diet}|${d.jainOk}|${d.declared.join()}`));
  }
  const report = {
    rows: {
      restaurants: { read: rawR.length, accepted: restaurants.length },
      dishes: { read: rawD.length, accepted: dishes.length },
    },
    rejected,
    missing_values: { restaurants: missing(rawR), dishes: missing(rawD) },
    csv_differs_from_json: {
      restaurants: csvDifferences(rawR, parseCsv(files['restaurants.csv'])),
      dishes: csvDifferences(rawD, parseCsv(files['dishes.csv'])),
    },
    duplicates: {
      restaurant_names: Object.keys(names).filter((n) => names[n]! > 1),
      dishes_repeating_a_name_in_one_restaurant: repeats.reduce((s, n) => s + n - 1, 0),
    },
    restaurants: {
      by_city: countBy(restaurants, (r) => r.city),
      by_cuisine: countBy(restaurants, (r) => r.categories[0] ?? ''),
      by_listed_hours: countBy(restaurants, (r) => r.listedHours ?? ''),
      closed: restaurants.filter((r) => !r.isOpen).map((r) => r.id),
      hours_enforced: opts.enforceHours ?? false,
    },
    dishes: {
      per_restaurant: countBy(
        Object.values(countBy(dishes, (d) => d.restaurantId)),
        (n) => `${n} dishes`,
      ),
      distinct_names: new Set(dishes.map((d) => d.name)).size,
      distinct_names_ignoring_size: labels.size,
      by_diet: countBy(dishes, (d) => d.diet),
      jain_friendly: dishes.filter((d) => d.jainOk).length,
      by_spice_level: countBy(dishes, (d) => String(d.spiceLevel)),
      price_rupees: {
        min: Math.min(...dishes.map((d) => d.pricePaise)) / 100,
        max: Math.max(...dishes.map((d) => d.pricePaise)) / 100,
      },
      prep_minutes: {
        min: Math.min(...dishes.map((d) => d.prepMinutes)),
        max: Math.max(...dishes.map((d) => d.prepMinutes)),
      },
      declared_allergens: countBy(
        dishes.flatMap((d) => d.declared),
        (a) => a,
      ),
      same_dish_labelled_differently: [...labels].filter(([, s]) => s.size > 1).map(([n]) => n),
    },
    safety: {
      corrected_labels: groupByDish(
        dishes.filter((d) => d.corrections.length),
        (d) => d.corrections,
      ),
      allergens_added_from_the_name: groupByDish(
        dishes.filter((d) => d.inferred.length),
        (d) => d.inferred,
      ),
      unrecognised_allergen_names: [
        ...new Set(
          rawD
            .flatMap((d) => (Array.isArray(d.allergens) ? (d.allergens as string[]) : []))
            .filter((a) => normalizeAllergens([a]).join() !== a),
        ),
      ],
      descriptions_withheld: restaurants
        .filter((r) => looksInjected(r.description))
        .map((r) => ({ id: r.id, name: r.name, text: r.description ?? '' })),
    },
  };
  function groupByDish(list: EnrichedDish[], what: (d: EnrichedDish) => string[]) {
    const m = new Map<string, { dish: string; added: string[]; rows: number }>();
    for (const d of list) {
      const k = `${baseName(d.name)}|${what(d).join()}`;
      const e = m.get(k) ?? { dish: baseName(d.name), added: what(d), rows: 0 };
      e.rows++;
      m.set(k, e);
    }
    return [...m.values()];
  }
  return { restaurants, dishes, report };
}
export type IngestionReport = ReturnType<typeof convert>['report'];
