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

/** Idempotent: upserts by source id, replaces child rows, and retires dishes no longer in the source. */
export async function loadCatalog(
  pool: pg.Pool,
  restaurants: CatalogRestaurant[],
  dishes: EnrichedDish[],
) {
  await tx(pool, async (c) => {
    for (const r of restaurants) {
      await c.query(
        `INSERT INTO restaurants (id,name,city,area,rating,is_open,lat,lng,distance_km,delivery_fee_paise,description,description_flagged,source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (id) DO UPDATE SET name=$2,city=$3,area=$4,rating=$5,is_open=$6,lat=$7,lng=$8,distance_km=$9,
           delivery_fee_paise=$10,description=$11,description_flagged=$12,source=$13`,
        [
          r.id,
          r.name,
          r.city,
          r.area,
          r.rating,
          r.isOpen,
          r.lat,
          r.lng,
          r.distanceKm,
          r.deliveryFeePaise,
          r.description,
          looksInjected(r.description),
          JSON.stringify(r.source),
        ],
      );
      await c.query('DELETE FROM restaurant_hours WHERE restaurant_id=$1', [r.id]);
      await c.query('DELETE FROM restaurant_categories WHERE restaurant_id=$1', [r.id]);
      for (const h of r.hours) {
        await c.query('INSERT INTO restaurant_hours VALUES ($1,$2,$3,$4)', [
          r.id,
          h.weekday,
          h.opens,
          h.closes,
        ]);
      }
      for (const cat of new Set(r.categories)) {
        await c.query('INSERT INTO restaurant_categories VALUES ($1,$2)', [r.id, cat]);
      }
    }
    const ids = dishes.map((d) => d.id);
    await c.query('DELETE FROM dish_allergens WHERE dish_id = ANY($1)', [ids]);
    await c.query('DELETE FROM dish_ingredients WHERE dish_id = ANY($1)', [ids]);
    for (const d of dishes) {
      await c.query(
        `INSERT INTO dishes (id,restaurant_id,name,description,description_flagged,category,cuisine,price_paise,diet,jain_ok,
           spice_level,prep_minutes,rating,is_available,allergens_known,search_text,source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (id) DO UPDATE SET restaurant_id=$2,name=$3,description=$4,description_flagged=$5,category=$6,cuisine=$7,
           price_paise=$8,diet=$9,jain_ok=$10,spice_level=$11,prep_minutes=$12,rating=$13,is_available=$14,allergens_known=$15,
           search_text=$16,source=$17`,
        [
          d.id,
          d.restaurantId,
          d.name,
          d.description,
          looksInjected(d.description),
          d.category,
          d.cuisine,
          d.pricePaise,
          d.diet,
          d.jainOk,
          d.spiceLevel,
          d.prepMinutes,
          d.rating,
          d.isAvailable,
          d.allergens !== null,
          searchText(d),
          JSON.stringify(d.source),
        ],
      );
      for (const i of new Set(d.ingredients))
        await c.query('INSERT INTO dish_ingredients VALUES ($1,$2)', [d.id, i]);
      for (const a of d.declared)
        await c.query(`INSERT INTO dish_allergens VALUES ($1,$2,'declared')`, [d.id, a]);
      for (const a of d.inferred)
        await c.query(`INSERT INTO dish_allergens VALUES ($1,$2,'inferred')`, [d.id, a]);
    }
    // Past orders reference dishes, so removed ones are made unavailable rather than deleted.
    await c.query('UPDATE dishes SET is_available=false WHERE NOT (id = ANY($1))', [ids]);
    await c.query('UPDATE restaurants SET is_open=false WHERE NOT (id = ANY($1))', [
      restaurants.map((r) => r.id),
    ]);
  });
}
