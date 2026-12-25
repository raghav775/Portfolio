/**
 * Delivery time = preparation time + distance-based travel time.
 *
 * Travel is an approximation: straight-line distance x 1.3 (roads are not straight)
 * at an average 20 km/h city riding speed, i.e. 3.9 minutes per straight-line km.
 */
export interface Point {
  lat: number;
  lng: number;
}
export const ROAD_FACTOR = 1.3;
export const RIDER_KMPH = 20;

export function haversineKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function travelMinutes(straightLineKm: number): number {
  return Math.ceil(((straightLineKm * ROAD_FACTOR) / RIDER_KMPH) * 60);
}

/** A cart is cooked in parallel, so preparation is the slowest dish, not the sum. */
export function etaMinutes(prepMinutes: readonly number[], travel: number): number {
  return Math.max(0, ...prepMinutes) + travel;
}

/** City centres, used when an address has no coordinates (there is no geocoder). */
const CITIES: Record<string, Point & { aliases: string[] }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, aliases: ['bangalore', 'blr', 'bengaluru'] },
  Mumbai: { lat: 19.076, lng: 72.8777, aliases: ['mumbai', 'bombay'] },
  Delhi: { lat: 28.6139, lng: 77.209, aliases: ['delhi', 'new delhi', 'delhi ncr', 'ncr'] },
  Hyderabad: { lat: 17.385, lng: 78.4867, aliases: ['hyderabad', 'hyd', 'secunderabad'] },
  Chennai: { lat: 13.0827, lng: 80.2707, aliases: ['chennai', 'madras'] },
  Pune: { lat: 18.5204, lng: 73.8567, aliases: ['pune', 'poona'] },
  Kolkata: { lat: 22.5726, lng: 88.3639, aliases: ['kolkata', 'calcutta'] },
  Ahmedabad: { lat: 23.0225, lng: 72.5714, aliases: ['ahmedabad', 'amdavad'] },
  Jaipur: { lat: 26.9124, lng: 75.7873, aliases: ['jaipur'] },
  Gurugram: { lat: 28.4595, lng: 77.0266, aliases: ['gurugram', 'gurgaon'] },
};

/** Canonical city name, or null when it is not a city we know. */
export function normalizeCity(raw: string): string | null {
  const s = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  return Object.entries(CITIES).find(([, c]) => c.aliases.includes(s))?.[0] ?? null;
}
export function cityCentre(city: string): Point | null {
  const c = CITIES[city];
  return c ? { lat: c.lat, lng: c.lng } : null;
}
export const CITY_ALIASES = Object.entries(CITIES).flatMap(([name, c]) =>
  c.aliases.map((a) => [a, name] as const),
);
