import type { Db } from '../db.js';
import { closestWord } from '../domain/spelling.js';
import { normalizeAllergens, unreported } from '../domain/allergens.js';
import { stricterDiet, type Diet } from '../domain/diet.js';
import { haversineKm, normalizeCity, travelMinutes, type Point } from '../domain/geo.js';
import { isOpenAt, type Hours } from '../domain/hours.js';
import { deliveryFeePaise, rupees, SERVICE_FEE_PAISE } from '../domain/pricing.js';
import { AppError, notFound } from '../errors.js';
import { cartOwner } from './groups.js';
import { dishIssues, loadPolicy, type GuardedDish, type Issue } from './guard.js';

export interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  area: string | null;
  rating: number | null;
  is_open: boolean;
  listed_hours: string | null;
  enforce_hours: boolean;
  lat: number | null;
  lng: number | null;
  distance_km: number | null;
  delivery_fee_paise: number | null;
  description: string | null;
  description_flagged: boolean;
  hours: Hours[];
  categories: string[];
}
export interface DishRow extends GuardedDish {
  restaurant_id: string;
  description: string | null;
  description_flagged: boolean;
  category: string | null;
  cuisine: string | null;
  price_paise: number;
  spice_level: number | null;
  prep_minutes: number;
  rating: number | null;
  is_available: boolean;
}

const RESTAURANT_SQL = `SELECT r.id,r.name,r.city,r.area,r.rating,r.is_open,r.listed_hours,r.enforce_hours,r.lat,r.lng,r.distance_km,r.delivery_fee_paise,r.description,r.description_flagged,
  coalesce((SELECT jsonb_agg(jsonb_build_object('weekday',h.weekday,'opens',h.opens,'closes',h.closes)) FROM restaurant_hours h WHERE h.restaurant_id=r.id),'[]') AS hours,
  coalesce((SELECT array_agg(k.category ORDER BY k.category) FROM restaurant_categories k WHERE k.restaurant_id=r.id),'{}') AS categories
  FROM restaurants r`;
const DISH_COLS = `d.id,d.restaurant_id,d.name,d.description,d.description_flagged,d.category,d.cuisine,d.price_paise,d.diet,d.jain_ok,d.spice_level,
  d.prep_minutes,d.rating,d.is_available,d.allergens_known,
  coalesce((SELECT array_agg(a.allergen ORDER BY a.allergen) FROM dish_allergens a WHERE a.dish_id=d.id),'{}') AS allergens,
  coalesce((SELECT array_agg(i.ingredient ORDER BY i.ingredient) FROM dish_ingredients i WHERE i.dish_id=d.id),'{}') AS ingredients`;

/** The restaurant's own flag always applies; its listed hours only when ingestion chose to enforce them. */
export const takesOrders = (
  r: Pick<RestaurantRow, 'is_open' | 'enforce_hours' | 'hours'>,
  at: Date,
) => isOpenAt(r.is_open, r.enforce_hours ? r.hours : [], at);

export async function getRestaurant(db: Db, id: string): Promise<RestaurantRow> {
  const { rows } = await db.query(`${RESTAURANT_SQL} WHERE r.id=$1`, [id]);
  if (!rows[0]) throw notFound('That restaurant');
  return rows[0];
}
export async function getDishes(db: Db, ids: string[]): Promise<Map<string, DishRow>> {
  const { rows } = await db.query(`SELECT ${DISH_COLS} FROM dishes d WHERE d.id=ANY($1)`, [ids]);
  return new Map(rows.map((r) => [r.id, r]));
}

export function distanceKm(
  r: Pick<RestaurantRow, 'lat' | 'lng' | 'distance_km'>,
  to: Point,
): number {
  if (r.lat !== null && r.lng !== null) return haversineKm({ lat: r.lat, lng: r.lng }, to);
  if (r.distance_km !== null) return r.distance_km;
  throw new AppError('DISTANCE_UNKNOWN', 'We cannot estimate delivery from this restaurant.', 409);
}

export async function deliveryPoint(db: Db, userId: string) {
  const { rows } = await db.query(
    `SELECT a.id,a.label,a.line,a.city,a.lat,a.lng FROM addresses a JOIN carts c ON c.user_id=a.user_id
     WHERE a.user_id=$1 AND (a.id=c.address_id OR (c.address_id IS NULL AND a.is_default)) LIMIT 1`,
    [userId],
  );
  if (!rows[0]) throw new AppError('ADDRESS_REQUIRED', 'Add a delivery address first.', 409);
  return rows[0] as {
    id: string;
    label: string;
    line: string;
    city: string;
    lat: number;
    lng: number;
  };
}

/** Third-party copy is only surfaced when it does not look like an instruction. */
const safeText = (text: string | null, flagged: boolean) =>
  flagged ? null : (text?.slice(0, 300) ?? null);

export function presentRestaurant(r: RestaurantRow, km: number, now: Date) {
  return {
    restaurant_id: r.id,
    name: r.name,
    city: r.city,
    area: r.area,
    cuisines: r.categories,
    rating: r.rating,
    is_open: takesOrders(r, now),
    listed_hours: r.listed_hours,
    distance_km: Math.round(km * 10) / 10,
    delivery_fee: rupees(deliveryFeePaise(r.delivery_fee_paise, km)),
    description: safeText(r.description, r.description_flagged),
    description_withheld: r.description_flagged,
  };
}
export function presentDish(d: DishRow, issues: Issue[], etaMinutes: number) {
  return {
    dish_id: d.id,
    restaurant_id: d.restaurant_id,
    name: d.name,
    price: rupees(d.price_paise),
    category: d.category,
    cuisine: d.cuisine,
    diet: d.diet,
    jain_friendly: d.jain_ok === true,
    spice_level: d.spice_level,
    allergens: d.allergens,
    allergen_info_available: d.allergens_known,
    ingredients: d.ingredients,
    prep_minutes: d.prep_minutes,
    eta_minutes: etaMinutes,
    rating: d.rating,
    is_available: d.is_available,
    description: safeText(d.description, d.description_flagged),
    suitable_for_you: issues.length === 0,
    not_suitable_because: issues.map((i) => i.message),
  };
}

export interface SearchFilters {
  query?: string | undefined;
  city?: string | undefined;
  cuisine?: string | undefined;
  category?: string | undefined;
  diet?: Diet | undefined;
  allergens?: string[] | undefined;
  max_price?: number | undefined;
  min_price?: number | undefined;
  min_rating?: number | undefined;
  max_eta_minutes?: number | undefined;
  min_spice?: number | undefined;
  max_spice?: number | undefined;
  jain?: boolean | undefined;
  nonveg_only?: boolean | undefined;
  include_closed?: boolean | undefined;
  include_over_budget?: boolean | undefined;
  sort?: 'relevance' | 'price' | 'rating' | 'eta' | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

const STOP = new Set(
  'a an the and or of for with in on to me i my we us some something anything food dish dishes meal order get want please find show best good nice under within'.split(
    ' ',
  ),
);
export function queryTerms(q: string): string[] {
  return [
    ...new Set(
      q
        .toLowerCase()
        .normalize('NFKC')
        .match(/[\p{L}\p{N}]+/gu) ?? [],
    ),
  ]
    .filter((t) => !STOP.has(t) && t.length > 1)
    .slice(0, 8);
}
/** Word-prefix match so "momo" finds "momos"; terms contain only letters and digits. */
const termPattern = (t: string) => `\\m${t.length > 3 ? t.replace(/(es|s)$/, '') : t}`;

/** Fixes misspelled menu words and reports words that match nothing on any menu. */
async function resolveTerms(db: Db, query: string | undefined) {
  const terms = query ? queryTerms(query) : [];
  const corrected: { from: string; to: string }[] = [];
  const unmatched: string[] = [];
  if (terms.length) {
    const { rows } = await db.query<{ n: number }>(
      `SELECT n::int FROM unnest($1::text[]) WITH ORDINALITY AS x(t, n)
        WHERE NOT EXISTS (SELECT 1 FROM dishes d WHERE d.search_text ~ x.t)
          AND NOT EXISTS (SELECT 1 FROM restaurants r WHERE lower(r.name) ~ x.t)`,
      [terms.map(termPattern)],
    );
    if (rows.length) {
      const { rows: vocabulary } = await db.query<{ w: string }>(
        `SELECT DISTINCT w FROM (SELECT search_text AS s FROM dishes UNION SELECT lower(name) FROM restaurants) x,
          regexp_split_to_table(x.s, '[^a-z]+') w WHERE length(w) > 2 ORDER BY w`,
      );
      for (const { n } of rows) {
        const from = terms[n - 1]!;
        const to = closestWord(
          from,
          vocabulary.map((v) => v.w),
        );
        if (to) {
          terms[n - 1] = to;
          corrected.push({ from, to });
        } else unmatched.push(from);
      }
    }
  }
  return { terms, corrected, unmatched };
}

export async function search(db: Db, userId: string, f: SearchFilters, now = new Date()) {
  const { policy, city: homeCity } = await loadPolicy(db, userId);
  const address = await deliveryPoint(db, await cartOwner(db, userId));
  let city = address.city ?? homeCity;
  if (f.city) {
    const c = normalizeCity(f.city);
    if (!c)
      throw new AppError('UNKNOWN_CITY', `Twiggy does not operate in "${f.city.slice(0, 40)}".`);
    city = c;
  }
  const diet = f.jain ? 'jain' : stricterDiet(policy.diet, f.diet);
  const allergens = [...new Set([...policy.allergens, ...normalizeAllergens(f.allergens ?? [])])];
  const maxEta = f.max_eta_minutes ?? policy.maxEtaMinutes;
  const limit = Math.min(f.limit ?? 10, 50);
  const offset = f.offset ?? 0;
  const ceiling = Math.min(
    f.include_over_budget ? Infinity : policy.budgetPaise,
    policy.maxTotalPaise ?? Infinity,
  );
  const silent = unreported(allergens).length > 0;

  // Step 1: open restaurants in the city, with travel time and fees worked out once each.
  const { rows: candidates } = await db.query<RestaurantRow>(
    `${RESTAURANT_SQL} WHERE r.city=$1 ${f.include_closed ? '' : 'AND r.is_open'}`,
    [city],
  );
  const near = candidates
    .map((r) => ({ r, km: distanceKm(r, address) }))
    .filter(({ r }) => f.include_closed || takesOrders(r, now))
    .filter(({ r }) => f.min_rating === undefined || (r.rating ?? 0) >= f.min_rating);
  const byId = new Map(near.map((x) => [x.r.id, x]));
  const { terms, corrected, unmatched } = await resolveTerms(db, f.query);

  // Step 2: dishes, filtered, ranked and paginated by the database.
  const travelById = near.map((x) => travelMinutes(x.km));
  // `found` keeps what a filter removes, so the answer can say why something is missing.
  const { rows: all } = await db.query<
    DishRow & {
      travel: number;
      full_count: number;
      full_match: boolean;
      hidden: Record<string, number>;
    }
  >(
    // A food word in a restaurant's name says nothing about its dishes: "chicken biryani" must not
    // match a chicken roll at "Biryani Express". Name words count when no dish uses them, or when the
    // query spells out the whole name (numbers aside).
    `WITH q AS (SELECT t, NOT EXISTS (SELECT 1 FROM dishes x WHERE x.search_text ~ t) AS name_only
        FROM unnest($4::text[]) t),
     near AS (SELECT n.*, lower(nr.name) AS rname, NOT EXISTS (
          SELECT 1 FROM regexp_split_to_table(lower(nr.name), '[^a-z]+') w
           WHERE length(w) > 1 AND NOT EXISTS (SELECT 1 FROM q WHERE w ~ q.t)) AS named
        FROM unnest($1::text[],$2::int[],$3::int[]) AS n(rid,travel,fees) JOIN restaurants nr ON nr.id=n.rid),
     found AS (SELECT d.id, n.travel, d.rating, d.price_paise, d.prep_minutes,
        (SELECT count(*)::int FROM q WHERE d.search_text ~ t OR ((name_only OR n.named) AND n.rname ~ t)) AS hits,
        (SELECT count(*)::int FROM unnest($4::text[]) t WHERE lower(d.name) ~ t) AS name_hits,
        d.price_paise + n.fees <= $5 AS budget_ok,
        d.price_paise <= $6 AND d.price_paise >= $7
          AND ($8::int IS NULL OR d.prep_minutes + n.travel <= $8)
          AND ($9::int IS NULL OR d.spice_level >= $9) AND ($10::int IS NULL OR d.spice_level <= $10) AS limits_ok,
        CASE $13 WHEN 'nonveg' THEN true WHEN 'eggetarian' THEN d.diet IN ('veg','egg') WHEN 'veg' THEN d.diet='veg' ELSE d.diet='veg' AND d.jain_ok IS TRUE END AS diet_ok,
        cardinality($14::text[])=0 OR (d.allergens_known
          AND NOT EXISTS (SELECT 1 FROM dish_allergens a WHERE a.dish_id=d.id AND a.allergen=ANY($14))
          AND (NOT $19::boolean OR EXISTS (SELECT 1 FROM dish_ingredients i WHERE i.dish_id=d.id))) AS allergens_ok
      FROM dishes d JOIN near n ON n.rid=d.restaurant_id JOIN restaurants r ON r.id=d.restaurant_id
      WHERE d.is_available
        AND ($11::text IS NULL OR lower(d.cuisine) = lower($11) OR EXISTS (SELECT 1 FROM restaurant_categories k WHERE k.restaurant_id=r.id AND lower(k.category)=lower($11)))
        AND ($12::text IS NULL OR lower(d.category) = lower($12)) AND (NOT $18::boolean OR d.diet='nonveg')
     ),
     m AS (SELECT * FROM found WHERE budget_ok AND limits_ok AND diet_ok AND allergens_ok),
     page AS (SELECT *, count(*) OVER ()::int AS full_count FROM m
       WHERE cardinality($4::text[])=0 OR hits = (SELECT max(hits) FROM m) AND hits > 0
       ORDER BY CASE WHEN $15='price' THEN price_paise WHEN $15='eta' THEN prep_minutes+travel END ASC NULLS LAST,
                CASE WHEN $15='relevance' THEN name_hits END DESC NULLS LAST, rating DESC NULLS LAST, price_paise, id
       LIMIT $16 OFFSET $17),
     why AS (SELECT jsonb_build_object(
         'diet', count(*) FILTER (WHERE NOT diet_ok),
         'allergies', count(*) FILTER (WHERE diet_ok AND NOT allergens_ok),
         'budget', count(*) FILTER (WHERE diet_ok AND allergens_ok AND NOT budget_ok),
         'other_limits', count(*) FILTER (WHERE diet_ok AND allergens_ok AND budget_ok AND NOT limits_ok)) AS hidden
       FROM found WHERE hits = cardinality($4::text[]))
     SELECT ${DISH_COLS}, p.travel, p.full_count, p.hits = cardinality($4::text[]) AS full_match, why.hidden
       FROM why LEFT JOIN page p ON true LEFT JOIN dishes d ON d.id=p.id
      ORDER BY CASE WHEN $15='price' THEN p.price_paise WHEN $15='eta' THEN p.prep_minutes+p.travel END ASC NULLS LAST,
               CASE WHEN $15='relevance' THEN p.name_hits END DESC NULLS LAST, p.rating DESC NULLS LAST, p.price_paise, p.id`,
    [
      near.map((x) => x.r.id),
      travelById,
      near.map((x) => deliveryFeePaise(x.r.delivery_fee_paise, x.km) + SERVICE_FEE_PAISE),
      terms.map(termPattern),
      Math.min(ceiling, 2_000_000_000),
      f.max_price === undefined ? 2_000_000_000 : Math.round(f.max_price * 100),
      Math.round((f.min_price ?? 0) * 100),
      maxEta,
      f.min_spice ?? null,
      f.max_spice ?? null,
      f.cuisine ?? null,
      f.category ?? null,
      diet,
      allergens,
      f.sort ?? 'relevance',
      limit,
      offset,
      f.nonveg_only ?? false,
      silent,
    ],
  );
  const rows = all.filter((d) => d.id !== null);
  // Step 3: the shared guard has the last word (it also covers non-canonical allergens).
  const safe = rows.filter((d) => dishIssues(d, { diet, allergens }).length === 0);
  type Match = ReturnType<typeof presentDish> & { full_match: boolean };
  const groups = new Map<string, Match[]>();
  for (const d of safe) {
    const list = groups.get(d.restaurant_id) ?? [];
    list.push({
      ...presentDish(d, [], d.prep_minutes + d.travel),
      full_match: d.full_match,
    });
    groups.set(d.restaurant_id, list);
  }
  const total = rows[0]?.full_count ?? 0;
  return {
    city,
    applied: {
      diet,
      allergens_excluded: allergens,
      budget_including_fees: Number.isFinite(ceiling) ? rupees(ceiling) : null,
      max_price: f.max_price ?? null,
      max_eta_minutes: maxEta,
    },
    corrected_words: corrected,
    unmatched_words: unmatched,
    hidden_matches: all[0]!.hidden as {
      diet: number;
      allergies: number;
      budget: number;
      other_limits: number;
    },
    restaurants: [...groups].map(([id, list]) => {
      const { r, km } = byId.get(id)!;
      return { ...presentRestaurant(r, km, now), matching_dishes: list };
    }),
    total_dishes: total,
    limit,
    offset,
    next_offset: offset + rows.length < total ? offset + rows.length : null,
  };
}

export interface MenuFilters {
  query?: string | undefined;
  category?: string | undefined;
  diet?: Diet | undefined;
  max_price?: number | undefined;
  max_spice?: number | undefined;
  only_suitable?: boolean | undefined;
}

/** The full menu, with unsuitable dishes labelled rather than hidden unless asked. */
export async function menu(
  db: Db,
  userId: string,
  restaurantId: string,
  f: MenuFilters,
  now = new Date(),
) {
  const r = await getRestaurant(db, restaurantId);
  const { policy } = await loadPolicy(db, userId);
  const km = distanceKm(r, await deliveryPoint(db, await cartOwner(db, userId)));
  const travel = travelMinutes(km);
  const diet = stricterDiet(policy.diet, f.diet);
  const { rows } = await db.query<DishRow>(
    `SELECT ${DISH_COLS} FROM dishes d WHERE d.restaurant_id=$1
       AND ($2::text IS NULL OR lower(d.category)=lower($2)) AND ($3::int IS NULL OR d.price_paise<=$3)
       AND ($4::int IS NULL OR d.spice_level<=$4)
       AND (SELECT count(*) FROM unnest($5::text[]) t WHERE d.search_text ~ t) = cardinality($5::text[])
     ORDER BY d.category NULLS LAST, d.name, d.id`,
    [
      r.id,
      f.category ?? null,
      f.max_price === undefined ? null : Math.round(f.max_price * 100),
      f.max_spice ?? null,
      f.query ? queryTerms(f.query).map(termPattern) : [],
    ],
  );
  const items = rows
    .map((d) =>
      presentDish(d, dishIssues(d, { diet, allergens: policy.allergens }), d.prep_minutes + travel),
    )
    .filter((d) => !f.only_suitable || (d.suitable_for_you && d.is_available));
  return { restaurant: presentRestaurant(r, km, now), items, total_items: items.length };
}

export async function facets(db: Db) {
  const { rows } = await db.query(`SELECT
    (SELECT array_agg(DISTINCT city ORDER BY city) FROM restaurants) AS cities,
    (SELECT array_agg(DISTINCT category ORDER BY category) FROM restaurant_categories) AS cuisines`);
  return {
    cities: (rows[0].cities ?? []) as string[],
    cuisines: (rows[0].cuisines ?? []) as string[],
  };
}
