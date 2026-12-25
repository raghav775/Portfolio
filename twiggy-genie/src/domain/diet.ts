/**
 * Dietary classification rules. These are enforced in code by every write path
 * (cart, preview, order), never delegated to a language model.
 */
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

/** What a dish *is*. `unknown` means the source data was missing or contradictory. */
export type DishDiet = 'veg' | 'egg' | 'nonveg' | 'unknown';

const MEAT =
  /\b(chicken|murgh?|mutton|lamb|goat|gosht|keema|kheema|beef|pork|bacon|ham|pepperoni|salami|sausages?|fish|machh?li|meen|prawns?|jhinga|shrimps?|crabs?|squid|lobster|tuna|salmon|surmai|pomfret|rohu|hilsa|anchov(?:y|ies)|turkey|duck|nihari|gelatine?|lard|fish sauce|oyster sauce|bone broth)\b/i;
const EGG = /\b(eggs?|anda|omelett?e|mayonnaise|egg wash)\b/i;
/** Phrases that name a meat or egg but describe its absence or a plant-based stand-in. */
const NOT_ANIMAL =
  /\b(egg[- ]?less|egg[- ]free|(?:vegan|veg|veggie|vegetarian|mock|soya?|plant[- ]based|jackfruit) (?:chicken|mutton|keema|kheema|fish|prawns?|ham|bacon|sausages?|eggs?|mayonnaise|egg))\b/gi;

/** Onion, garlic and root vegetables: excluded by a Jain diet, besides meat and egg. */
const JAIN_EXCLUDED =
  /\b(onions?|pyaa?z|garlic|lahsun|lehsun|potato(?:es)?|aloo|carrots?|gajar|beetroots?|radish(?:es)?|mooli|ginger|adrak|turnips?|yams?|sweet potato(?:es)?|shakarkand|leeks?|shallots?|spring onions?|scallions?|chives?|mushrooms?|honey|root vegetables?)\b/i;
const JAIN_ABSENT =
  /\bno (?:onions?|garlic|potato(?:es)?|root vegetables?)(?:[ ,&/]+(?:or |and |no )?(?:onions?|garlic|potato(?:es)?))*\b/gi;

export function containsMeat(text: string): boolean {
  return MEAT.test(text.replace(NOT_ANIMAL, ' '));
}
export function containsEgg(text: string): boolean {
  return EGG.test(text.replace(NOT_ANIMAL, ' '));
}
export function jainExcludedIn(text: string): string | null {
  return text.replace(JAIN_ABSENT, ' ').match(JAIN_EXCLUDED)?.[0]?.toLowerCase() ?? null;
}

const STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
/** The stricter of two diets. A per-order preference may tighten the profile, never loosen it. */
export function stricterDiet(a: Diet, b: Diet | null | undefined): Diet {
  return b && STRICTNESS[b] > STRICTNESS[a] ? b : a;
}

export function normalizeDiet(input: string): Diet | null {
  const s = input
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  if (['veg', 'vegetarian', 'pureveg', 'vegan', 'shakahari'].includes(s)) return 'veg';
  if (['nonveg', 'nonvegetarian', 'any', 'none', 'omnivore'].includes(s)) return 'nonveg';
  if (['egg', 'eggetarian', 'eggitarian', 'ovovegetarian', 'eggs'].includes(s)) return 'eggetarian';
  return s === 'jain' ? 'jain' : null;
}

export interface DietFacts {
  diet: DishDiet;
  /** null = the source does not say, treated as "not Jain-safe". */
  jainOk: boolean | null;
}

/** Null when the dish suits the diet, otherwise a reason that can be shown to the user. */
export function dietConflict(user: Diet, dish: DietFacts): string | null {
  if (user === 'nonveg') return null;
  if (dish.diet === 'unknown') return 'its vegetarian status could not be verified';
  if (dish.diet === 'nonveg') return `it is non-vegetarian and your diet is ${user}`;
  if (user === 'eggetarian') return null;
  if (dish.diet === 'egg') return `it contains egg and your diet is ${user}`;
  if (user === 'jain' && dish.jainOk !== true) return 'it is not confirmed Jain-friendly';
  return null;
}
