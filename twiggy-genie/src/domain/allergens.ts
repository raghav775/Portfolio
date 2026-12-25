/**
 * Allergen normalisation. Every name (from a profile, a dish, or an ingredient)
 * is mapped to one canonical token so that "Groundnut", "peanuts" and "moongphali"
 * can never slip past each other.
 */
const TABLE: Record<string, string[]> = {
  peanut: [
    'peanut',
    'peanuts',
    'groundnut',
    'groundnuts',
    'ground nut',
    'moongphali',
    'mungfali',
    'mungphali',
    'moongfali',
    'singdana',
    'arachis',
    'satay',
    'chikki',
  ],
  tree_nut: [
    'tree nut',
    'tree nuts',
    'treenut',
    'treenuts',
    'nut',
    'nuts',
    'cashew',
    'cashews',
    'kaju',
    'almond',
    'almonds',
    'badam',
    'walnut',
    'walnuts',
    'akhrot',
    'pistachio',
    'pistachios',
    'pista',
    'hazelnut',
    'hazelnuts',
    'pecan',
    'pecans',
    'macadamia',
    'pine nut',
    'pine nuts',
    'dry fruits',
    'praline',
  ],
  dairy: [
    'dairy',
    'doodh',
    'dudh',
    'makkhan',
    'chhaas',
    'milk',
    'lactose',
    'paneer',
    'cheese',
    'butter',
    'makhan',
    'makhani',
    'ghee',
    'curd',
    'dahi',
    'yogurt',
    'yoghurt',
    'cream',
    'malai',
    'khoya',
    'mawa',
    'mozzarella',
    'parmesan',
    'cheddar',
    'feta',
    'ricotta',
    'buttermilk',
    'chaas',
    'lassi',
    'raita',
    'whey',
    'casein',
    'condensed milk',
    'rabri',
    'kulfi',
    'ice cream',
    'milk solids',
    'hung curd',
    'chenna',
    'chhena',
  ],
  gluten: [
    'gluten',
    'wheat',
    'gehu',
    'gehun',
    'atta',
    'maida',
    'flour',
    'refined flour',
    'wheat flour',
    'whole wheat',
    'sooji',
    'suji',
    'semolina',
    'rava',
    'barley',
    'rye',
    'bread',
    'breadcrumbs',
    'bread crumbs',
    'naan',
    'roti',
    'paratha',
    'pav',
    'bun',
    'pasta',
    'noodles',
    'seitan',
    'vermicelli',
  ],
  egg: [
    'egg',
    'eggs',
    'anda',
    'ande',
    'albumen',
    'mayonnaise',
    'mayo',
    'omelette',
    'omelet',
    'meringue',
  ],
  soy: [
    'soy',
    'soya',
    'soybean',
    'soybeans',
    'soyabean',
    'tofu',
    'soy sauce',
    'soya sauce',
    'edamame',
    'miso',
    'tempeh',
    'soya chunks',
  ],
  fish: [
    'fish',
    'machli',
    'machhli',
    'macchi',
    'machhi',
    'meen',
    'salmon',
    'tuna',
    'surmai',
    'pomfret',
    'rohu',
    'hilsa',
    'basa',
    'anchovy',
    'anchovies',
    'fish sauce',
  ],
  shellfish: [
    'shellfish',
    'crustacean',
    'crustaceans',
    'prawn',
    'prawns',
    'shrimp',
    'shrimps',
    'jhinga',
    'crab',
    'lobster',
    'squid',
    'clam',
    'clams',
    'mussel',
    'mussels',
    'oyster',
    'oysters',
    'oyster sauce',
    'mollusc',
    'molluscs',
    'seafood',
  ],
  sesame: ['sesame', 'til', 'gingelly', 'tahini', 'sesame oil', 'sesame seeds', 'hummus'],
  mustard: ['mustard', 'sarson', 'rai', 'kasundi', 'mustard oil', 'mustard seeds'],
  coconut: ['coconut', 'nariyal', 'coconut milk', 'copra'],
};

const ALIAS = new Map<string, string>();
for (const [canon, names] of Object.entries(TABLE)) {
  ALIAS.set(canon, canon);
  for (const n of names) ALIAS.set(n, canon);
}
/** Generic terms that cover more than one canonical allergen. */
const GROUPS: Record<string, string[]> = {
  nut: ['tree_nut', 'peanut'],
  nuts: ['tree_nut', 'peanut'],
  'all nuts': ['tree_nut', 'peanut'],
  'any nuts': ['tree_nut', 'peanut'],
  seafood: ['fish', 'shellfish'],
};
/** Words that look like an allergen but are plant-based, so must not be flagged from free text. */
const LOOKALIKES =
  /\b(coconut (?:milk|cream|curd|butter)|(?:almond|cashew|soya?|oat|rice) (?:milk|curd|cream|yogh?urt)|(?:cocoa|peanut|almond|cashew|nut) butter|cream of tartar|butter ?beans?|(?:rice|glass) (?:noodles|vermicelli)|(?:gram|rice|corn|besan|ragi|jowar|bajra|almond|buckwheat) (?:flour|atta|roti)|corn ?flour|vegan (?:cheese|butter|mayo(?:nnaise)?|cream)|egg[- ]?less mayo(?:nnaise)?|dairy[- ]free|gluten[- ]free|nut[- ]free|egg[- ]?less|egg[- ]free|butternut|nutmeg|doughnut|eggplant)\b/gi;
/** The part of a lookalike that is still an allergen: "almond milk" is not dairy but is a tree nut. */
const RESIDUE: [RegExp, string][] = [
  [/coconut/i, 'coconut'],
  [/almond|cashew|\bnut butter/i, 'tree_nut'],
  [/peanut/i, 'peanut'],
  [/soy/i, 'soy'],
];

export function clean(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Canonical tokens for a declared allergen. Unrecognised names are kept as a
 * cleaned literal, so they are still matched against dish data rather than ignored.
 */
export function normalizeAllergen(raw: string): string[] {
  const s = clean(raw)
    .replace(
      /\b(allergy|allergic|allergies|allergen|intolerance|intolerant|free|products?|contains|to|no)\b/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return [];
  const group = GROUPS[s];
  if (group) return group;
  const direct = ALIAS.get(s) ?? ALIAS.get(s.replace(/s$/, ''));
  return [direct ?? s.replace(/ /g, '_')];
}

export function normalizeAllergens(raw: readonly string[]): string[] {
  return [...new Set(raw.flatMap((r) => r.split(/[,;/|]/)).flatMap(normalizeAllergen))].sort();
}

const PATTERNS = Object.entries(TABLE).map(([canon, names]) => {
  const alts = names
    .filter((n) => !GROUPS[n])
    .sort((a, b) => b.length - a.length)
    .join('|');
  return [canon, new RegExp(`\\b(?:${alts})\\b`, 'i')] as const;
});

/** Allergens implied by an ingredient, dish name, or customisation note. */
export function allergensInText(text: string): string[] {
  const found = new Set<string>();
  const rest = text.replace(LOOKALIKES, (m) => {
    if (!/free|less/i.test(m)) for (const [re, canon] of RESIDUE) if (re.test(m)) found.add(canon);
    return ' ';
  });
  for (const [canon, re] of PATTERNS) if (re.test(rest)) found.add(canon);
  // "mixed nuts" or "seafood" could be any member of the group, so all of them are assumed.
  if (/\bnuts?\b/i.test(rest.replace(/\b(?:tree|ground|pine)[ -]?nuts?\b/gi, ' ')))
    GROUPS.nuts!.forEach((a) => found.add(a));
  if (/\bseafood\b/i.test(rest)) GROUPS.seafood!.forEach((a) => found.add(a));
  return [...found].sort();
}

/**
 * Allergens the catalogue can speak about: the seven the dataset declares, plus fish, which its dish
 * names always give away. For anything else (mustard, sesame, kiwi...) silence proves nothing.
 */
const REPORTED = new Set([
  'peanut',
  'tree_nut',
  'dairy',
  'gluten',
  'soy',
  'egg',
  'shellfish',
  'fish',
]);
export const unreported = (allergens: readonly string[]) =>
  allergens.filter((a) => !REPORTED.has(a));

export const allergenLabel = (canon: string) => canon.replace(/_/g, ' ');
