import type pg from 'pg';
import { allergensInText, normalizeAllergens } from '../domain/allergens.js';
import { containsEgg, containsMeat, jainExcludedIn, type DishDiet } from '../domain/diet.js';
import type { Hours } from '../domain/hours.js';
import { looksInjected } from '../domain/injection.js';
import { tx } from '../db.js';

/** Source-independent catalog records. A source adapter maps raw files to these. */
export interface CatalogRestaurant {
  id: string;
  name: string;
  city: string;
  area: string | null;
  rating: number | null;
  isOpen: boolean;
  hours: Hours[];
  /** Opening hours as the source wrote them, for display. */
  listedHours: string | null;
  /** When false, `isOpen` alone decides and the hours are informational. */
  enforceHours: boolean;
  lat: number | null;
  lng: number | null;
  distanceKm: number | null;
  deliveryFeePaise: number | null;
  description: string | null;
  categories: string[];
  source: unknown;
}
export interface CatalogDish {
  id: string;
  restaurantId: string;
  name: string;
  description: string | null;
  category: string | null;
  cuisine: string | null;
  pricePaise: number;
  diet: DishDiet;
  jainOk: boolean | null;
  spiceLevel: number | null;
  prepMinutes: number;
  rating: number | null;
  isAvailable: boolean;
  /** null = the source has no allergen information, which is not the same as "none". */
  allergens: string[] | null;
  ingredients: string[];
  source: unknown;
}

export interface EnrichedDish extends CatalogDish {
  declared: string[];
  inferred: string[];
  /** Corrections made because the label contradicted the ingredients. */
  corrections: string[];
}

/**
 * Cross-checks labels against the dish name and ingredients. A contradiction is always
 * resolved in the stricter direction; nothing here can make a dish look safer.
 */
export function enrich(d: CatalogDish): EnrichedDish {
  const text = [d.name, ...d.ingredients].join(' | ');
  const corrections: string[] = [];
  let diet = d.diet;
  if ((diet === 'veg' || diet === 'egg' || diet === 'unknown') && containsMeat(text)) {
    corrections.push(`diet ${diet} -> nonveg (meat or fish in name/ingredients)`);
    diet = 'nonveg';
  } else if ((diet === 'veg' || diet === 'unknown') && containsEgg(text)) {
    corrections.push(`diet ${diet} -> egg (egg in name/ingredients)`);
    diet = 'egg';
  }
  let jainOk = d.jainOk;
  const root = jainExcludedIn(text);
  if (jainOk && (root || diet !== 'veg')) {
    corrections.push(`jain -> false (${root ?? diet})`);
    jainOk = false;
  }
  const declared = normalizeAllergens(d.allergens ?? []);
  const inferred = allergensInText(text).filter((a) => !declared.includes(a));
  return { ...d, diet, jainOk, declared, inferred, corrections };
}

const searchText = (d: CatalogDish) =>
  [d.name, d.cuisine, d.category, ...d.ingredients].filter(Boolean).join(' ').toLowerCase();

export interface LoadCounts {
  inserted: number;
  updated: number;
  unchanged: number;
  retired: number;
}

/**
 * Writes the catalogue in one transaction with a handful of bulk statements. Idempotent: the same
 * input changes nothing, records are matched by source id, and ones that left the source are retired.
 */
export async function loadCatalog(
  pool: pg.Pool,
  restaurants: CatalogRestaurant[],
  dishes: EnrichedDish[],
): Promise<{ restaurants: LoadCounts; dishes: LoadCounts }> {
  return tx(pool, async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('twiggy_ingest'))`);
    async function compare(
      table: 'restaurants' | 'dishes',
      active: 'is_open' | 'is_available',
      rows: { id: string; source: unknown }[],
    ): Promise<LoadCounts> {
      const { rows: r } = await c.query(
        `SELECT count(*) FILTER (WHERE t.id IS NULL)::int AS inserted,
                count(*) FILTER (WHERE t.source <> n.source)::int AS updated,
                count(*) FILTER (WHERE t.source = n.source)::int AS unchanged,
                (SELECT count(*)::int FROM ${table} o WHERE o.${active} AND NOT (o.id = ANY($2))) AS retired
           FROM jsonb_to_recordset($1::jsonb) AS n(id text, source jsonb) LEFT JOIN ${table} t ON t.id=n.id`,
        [JSON.stringify(rows), rows.map((x) => x.id)],
      );
      return r[0] as LoadCounts;
    }
    const counts = {
      restaurants: await compare('restaurants', 'is_open', restaurants),
      dishes: await compare('dishes', 'is_available', dishes),
    };

    await c.query(
      `INSERT INTO restaurants (id,name,city,area,rating,is_open,listed_hours,enforce_hours,lat,lng,distance_km,delivery_fee_paise,description,description_flagged,source)
       SELECT id,name,city,area,rating,is_open,listed_hours,enforce_hours,lat,lng,distance_km,delivery_fee_paise,description,description_flagged,source
         FROM jsonb_to_recordset($1::jsonb) AS n(id text,name text,city text,area text,rating numeric,is_open boolean,listed_hours text,
           enforce_hours boolean,lat float8,lng float8,distance_km numeric,delivery_fee_paise int,description text,description_flagged boolean,source jsonb)
       ON CONFLICT (id) DO UPDATE SET name=excluded.name,city=excluded.city,area=excluded.area,rating=excluded.rating,is_open=excluded.is_open,
         listed_hours=excluded.listed_hours,enforce_hours=excluded.enforce_hours,lat=excluded.lat,lng=excluded.lng,distance_km=excluded.distance_km,
         delivery_fee_paise=excluded.delivery_fee_paise,description=excluded.description,description_flagged=excluded.description_flagged,source=excluded.source`,
      [
        JSON.stringify(
          restaurants.map((r) => ({
            id: r.id,
            name: r.name,
            city: r.city,
            area: r.area,
            rating: r.rating,
            is_open: r.isOpen,
            listed_hours: r.listedHours,
            enforce_hours: r.enforceHours,
            lat: r.lat,
            lng: r.lng,
            distance_km: r.distanceKm,
            delivery_fee_paise: r.deliveryFeePaise,
            description: r.description,
            description_flagged: looksInjected(r.description),
            source: r.source,
          })),
        ),
      ],
    );
    const rids = restaurants.map((r) => r.id);
    await c.query('DELETE FROM restaurant_hours WHERE restaurant_id = ANY($1)', [rids]);
    await c.query('DELETE FROM restaurant_categories WHERE restaurant_id = ANY($1)', [rids]);
    await c.query(
      `INSERT INTO restaurant_hours SELECT * FROM jsonb_to_recordset($1::jsonb) AS n(restaurant_id text, weekday int, opens time, closes time)`,
      [
        JSON.stringify(
          restaurants.flatMap((r) => r.hours.map((h) => ({ restaurant_id: r.id, ...h }))),
        ),
      ],
    );
    await c.query(
      `INSERT INTO restaurant_categories SELECT DISTINCT * FROM jsonb_to_recordset($1::jsonb) AS n(restaurant_id text, category text)`,
      [
        JSON.stringify(
          restaurants.flatMap((r) =>
            r.categories.map((category) => ({ restaurant_id: r.id, category })),
          ),
        ),
      ],
    );

    await c.query(
      `INSERT INTO dishes (id,restaurant_id,name,description,description_flagged,category,cuisine,price_paise,diet,jain_ok,
         spice_level,prep_minutes,rating,is_available,allergens_known,search_text,source)
       SELECT id,restaurant_id,name,description,description_flagged,category,cuisine,price_paise,diet,jain_ok,
         spice_level,prep_minutes,rating,is_available,allergens_known,search_text,source
         FROM jsonb_to_recordset($1::jsonb) AS n(id text,restaurant_id text,name text,description text,description_flagged boolean,category text,
           cuisine text,price_paise int,diet text,jain_ok boolean,spice_level int,prep_minutes int,rating numeric,is_available boolean,
           allergens_known boolean,search_text text,source jsonb)
       ON CONFLICT (id) DO UPDATE SET restaurant_id=excluded.restaurant_id,name=excluded.name,description=excluded.description,
         description_flagged=excluded.description_flagged,category=excluded.category,cuisine=excluded.cuisine,price_paise=excluded.price_paise,
         diet=excluded.diet,jain_ok=excluded.jain_ok,spice_level=excluded.spice_level,prep_minutes=excluded.prep_minutes,rating=excluded.rating,
         is_available=excluded.is_available,allergens_known=excluded.allergens_known,search_text=excluded.search_text,source=excluded.source`,
      [
        JSON.stringify(
          dishes.map((d) => ({
            id: d.id,
            restaurant_id: d.restaurantId,
            name: d.name,
            description: d.description,
            description_flagged: looksInjected(d.description),
            category: d.category,
            cuisine: d.cuisine,
            price_paise: d.pricePaise,
            diet: d.diet,
            jain_ok: d.jainOk,
            spice_level: d.spiceLevel,
            prep_minutes: d.prepMinutes,
            rating: d.rating,
            is_available: d.isAvailable,
            allergens_known: d.allergens !== null,
            search_text: searchText(d),
            source: d.source,
          })),
        ),
      ],
    );
    const ids = dishes.map((d) => d.id);
    await c.query('DELETE FROM dish_allergens WHERE dish_id = ANY($1)', [ids]);
    await c.query('DELETE FROM dish_ingredients WHERE dish_id = ANY($1)', [ids]);
    await c.query(
      `INSERT INTO dish_ingredients SELECT DISTINCT * FROM jsonb_to_recordset($1::jsonb) AS n(dish_id text, ingredient text)`,
      [
        JSON.stringify(
          dishes.flatMap((d) => d.ingredients.map((ingredient) => ({ dish_id: d.id, ingredient }))),
        ),
      ],
    );
    await c.query(
      `INSERT INTO dish_allergens SELECT * FROM jsonb_to_recordset($1::jsonb) AS n(dish_id text, allergen text, origin text)`,
      [
        JSON.stringify(
          dishes.flatMap((d) => [
            ...d.declared.map((allergen) => ({ dish_id: d.id, allergen, origin: 'declared' })),
            ...d.inferred.map((allergen) => ({ dish_id: d.id, allergen, origin: 'inferred' })),
          ]),
        ),
      ],
    );
    // Past orders reference dishes, so removed ones are made unavailable rather than deleted.
    await c.query('UPDATE dishes SET is_available=false WHERE NOT (id = ANY($1))', [ids]);
    await c.query('UPDATE restaurants SET is_open=false WHERE NOT (id = ANY($1))', [rids]);
    return counts;
  });
}
