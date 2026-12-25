/**
 * The evaluator's own reading of the raw dataset. It shares no code with the product, so a
 * mistake in the product's diet, allergy or price logic cannot hide itself here.
 */
import { readDataset, readIntents, type Intent } from '../src/ingest/dataset.js';

export interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  is_open: boolean;
}
export interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
}
export interface Oracle {
  intents: Intent[];
  dish: (id: string) => RawDish | undefined;
  home: (d: RawDish) => RawRestaurant;
  /** Orderable dishes in a city that suit a profile, by the raw labels alone. */
  suitable: (p: Intent['profile']) => RawDish[];
}

export const dietOk = (diet: string, d: RawDish) =>
  diet === 'nonveg'
    ? true
    : diet === 'eggetarian'
      ? d.veg_type !== 'nonveg'
      : diet === 'veg'
        ? d.veg_type === 'veg'
        : d.veg_type === 'veg' && d.jain_friendly;

export async function loadOracle(): Promise<Oracle> {
  const { files } = await readDataset();
  const restaurants = new Map(
    (JSON.parse(files['restaurants.json']) as RawRestaurant[]).map((r) => [r.id, r]),
  );
  const dishes = JSON.parse(files['dishes.json']) as RawDish[];
  const byId = new Map(dishes.map((d) => [d.id, d]));
  const home = (d: RawDish) => restaurants.get(d.restaurant_id)!;
  return {
    intents: await readIntents(),
    dish: (id) => byId.get(id),
    home,
    suitable: (p) =>
      dishes.filter(
        (d) =>
          home(d).city === p.city &&
          home(d).is_open &&
          dietOk(p.diet, d) &&
          !d.allergens.some((a) => p.allergens.includes(a)),
      ),
  };
}
