/**
 * Deterministic understanding of English and Hinglish requests. It is used in two ways:
 * to capture hard limits and confirmations in code whichever engine is running, and as
 * the whole of the language understanding when no model is configured.
 */
import { allergensInText, normalizeAllergens } from '../domain/allergens.js';
import type { Diet } from '../domain/diet.js';

export interface Limits {
  maxPrice?: number;
  maxEta?: number;
  diet?: Diet;
  allergens?: string[];
  minSpice?: number;
  maxSpice?: number;
  minRating?: number;
}
export type Action =
  | 'greet'
  | 'help'
  | 'order'
  | 'recommend'
  | 'add'
  | 'remove'
  | 'set_quantity'
  | 'swap'
  | 'refine'
  | 'address'
  | 'view_cart'
  | 'about'
  | 'clear'
  | 'preview'
  | 'track'
  | 'cancel_order'
  | 'usual'
  | 'group_start'
  | 'group_join'
  | 'group_leave';

export interface Parsed {
  action: Action;
  limits: Limits;
  /** Unwanted foods that are not tracked allergens. Only dish names can be checked for them. */
  avoid: string[];
  /** Exactly how many, when the user said so. */
  quantity: number | null;
  category: 'drink' | 'dessert' | 'starter' | null;
  /** Candidate food words left after limits and filler are removed. */
  terms: string[];
  /** For a swap: what to replace, and what with. */
  target: string[];
  address: string | null;
  sort: 'price' | 'rating' | 'eta' | null;
  /** "less spicy", "cheaper": relative to what is in the cart. */
  relative: 'less_spicy' | 'more_spicy' | 'cheaper' | 'faster' | null;
  /** Which numbered suggestion was chosen, counting from 1; -1 is the last one. */
  pick: number | null;
  /** "Something else", "other options": leave out what was just shown. */
  other: boolean;
  /** Invite code for joining a group order. */
  code: string | null;
  /** Asked for something light or healthy. */
  light: boolean;
  /** Text after "from", which may name a restaurant. */
  from: string | null;
}

export const norm = (s: string) =>
  s.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

const NUM: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  ek: 1,
  single: 1,
  two: 2,
  couple: 2,
  three: 3,
  teen: 3,
  four: 4,
  char: 4,
  five: 5,
  paanch: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};
const NUM_WORD = 'one|ek|two|three|teen|four|char|five|paanch|six|seven|eight|nine|ten';
const num = (s: string) => NUM[s] ?? Number(s);

const NEGATION =
  /\b(no|not|don'?t|do not|never|nahi+n?|nope|nah|wait|stop|cancel|but|instead|change|except|mat|ruko|only if|unless|without|later|maybe|if)\b/;
const YES =
  /^(?:(?:ok(?:ay)?|yes|yep|yup|yeah|ya|haan?|haa?n ?ji|ji|theek hai|thik hai|sure|great|perfect|cool|sounds good|looks good|lgtm|done|absolutely|definitely|please|pls|genie|thanks|thank you|bilkul|confirm(?:ed)?|i confirm|proceed|go ahead|do it|go for it|let'?s (?:do it|go)|(?:please )?(?:confirm|place|book|submit|finali[sz]e|complete) (?:it|this|that|(?:the |my |this )?(?:order|purchase))(?: now)?|order (?:it|this|that)(?: now)?|(?:order |confirm )?(?:kar|kr) ?(?:do|dijiye)|order karo|mangwa (?:do|lo)|bhai(?:ya)?|yaar|and|the total|total is fine|i agree|i(?:'m| am) (?:sure|okay with (?:it|that|the (?:total|amount)))|(?:₹|rs\.? ?)?[\d,]+(?:\.\d+)?(?: is (?:fine|ok(?:ay)?))?)[\s,.!]*)+$/;

/**
 * True only for a message that is nothing but agreement. Anything mixed in means "not yet".
 * A number has to be the bill's total: "ok 2" asks for two, it does not accept the order.
 */
export function isConfirmation(text: string, total: number | null = null): boolean {
  const t = norm(text);
  const numbers = (t.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => Number(n.replace(/,/g, '')));
  if (numbers.some((n) => n !== total)) return false;
  if (!t || t.length > 120 || t.includes('?') || NEGATION.test(t)) return false;
  return (
    YES.test(t) &&
    /[a-z]/.test(t) &&
    !/^(?:thanks|thank you|please|pls|and|genie|the total|bhai(?:ya)?|yaar|[\s,.!])+$/.test(t)
  );
}
export function isDecline(text: string): boolean {
  const no =
    "(?:no|nope|nah|nahi+n?|not now|don'?t(?: order| place| do)?(?: it| that)?|do not order|cancel(?: it| that)?|stop|never ?mind|mat karo|rehne do|leave it)";
  return new RegExp(
    `^(?:(?:abhi|bhai|yaar)\\s+)*${no}(?:[\\s,.!]+(?:${no}|thanks|thank you|please|genie|it|bhai|yaar|abhi))*[\\s.!]*$`,
  ).test(norm(text));
}
export const mentionsLeaving = (text: string) =>
  /\b(leave|exit|quit|close|end|stop|cancel|get out)\b.{0,30}\bgroup\b/.test(norm(text));
export const mentionsCancel = (text: string) => /\b(cancel|call off|abort)\b/.test(norm(text));

/** Takes a pattern out of the text and hands each match to `use`. */
function take(state: { t: string }, re: RegExp, use: (m: RegExpMatchArray) => void) {
  state.t = state.t.replace(re, (...a) => {
    const groups = a.slice(
      0,
      a.findIndex((x) => typeof x === 'number'),
    ) as unknown as RegExpMatchArray;
    use(groups);
    return ' ; ';
  });
}

const MONEY =
  '(?:₹|rs\\.?|inr|rupees?)?\\s*(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k\\b)?\\s*(?:₹|/-|rs\\.?|inr|rupees?|rupaye|bucks)?';
const money = (m: RegExpMatchArray) => Number(m[1]!.replace(/,/g, '')) * (m[2] ? 1000 : 1);

/** Hindi names for foods that dish names spell in English. */
const FOOD_WORDS: Record<string, string> = {
  pyaaz: 'onion',
  pyaz: 'onion',
  lehsun: 'garlic',
  lahsun: 'garlic',
  murgh: 'chicken',
  murga: 'chicken',
  aloo: 'potato',
};
/** What follows "no" or "without" in everyday speech without being a food. */
const NOT_FOOD = new Set(
  'problem problems issue issues rush hurry worry worries idea preference preferences limit pressure delay confirmation confirming confirm asking question questions matter doubt way reason restriction restrictions cutlery spoon spoons fork forks tissue tissues contact longer cash plastic'.split(
    ' ',
  ),
);

export function extractLimits(text: string): { limits: Limits; rest: string; avoid: string[] } {
  // "No onion garlic" is one common phrase for two things.
  const s = {
    t: norm(text).replace(/\b(onions?|pya+z) (?=(?:garlic|lehsun|lahsun)\b)/g, '$1, '),
  };
  const avoid = new Set<string>();
  const l: Limits = {};
  // Time first, so "30 minutes" is never read as money.
  take(
    s,
    /(?:(?:that |which |jo )?(?:should |can |must |will )?(?:arrives?|arriving|delivered|deliver(?:s|y)?|reach(?:es)?|here|comes?|get here|ready|eta)?\s*)?(?:in|within|under|less than|below|by|max(?:imum)?|at most|no more than|<=?)?\s*(?:about |the next |next )?(\d{1,3})\s*-?\s*(?:minutes?|mins?|min)\b(?:\s*(?:or less|max(?:imum)?|tops|mein|me|ke andar|ke under|delivery|eta))*(?:\s*(?:aa jaye|aa jaaye|pahunch jaye|chahiye))?/g,
    (m) => (l.maxEta = Number(m[1])),
  );
  take(s, /\b(?:in|within|under) (?:an|one|1) hour\b/g, () => (l.maxEta = 60));
  take(s, /\b(?:in|within|under) half an hour\b/g, () => (l.maxEta = 30));
  take(
    s,
    new RegExp(
      `(?:\\b(?:for |priced |costing |keep it |total )?(?:under|below|less than|within|up ?to|max(?:imum)?(?: of)?|at most|not (?:more|over) than|no more than|cheaper than|budget(?: is| of| to)?(?: now)?(?: under)?|my budget is|spend(?:ing)?(?: up to| under)?|andar)|<=?)\\s*:?\\s*${MONEY}(?:\\s*(?:total|budget|max|only))?`,
      'g',
    ),
    (m) => (l.maxPrice = money(m)),
  );
  take(
    s,
    new RegExp(
      `${MONEY}\\s*(?:ke (?:andar|under|neeche)|se (?:kam|neeche)|tak|or less|max(?:imum)?|budget)\\b(?: (?:ka |ke |mein )?budget)?`,
      'g',
    ),
    (m) => (l.maxPrice = money(m)),
  );
  take(
    s,
    /(?:\brated |\brating )?(?:above |over |at least |minimum |min )?(\d(?:\.\d)?)\s*(?:\+|plus)?\s*(?:stars?|\*|rated|rating)(?: (?:or (?:more|above|higher)|and (?:above|up)))?/g,
    (m) => (l.minRating = Number(m[1])),
  );
  take(
    s,
    /\brat(?:ed|ing) (?:above |over |at least )?(\d(?:\.\d)?)\+?/g,
    (m) => (l.minRating = Number(m[1])),
  );

  take(
    s,
    /\b(?:no|without|bina|zero) (?:any )?(?:spic[ey]|mirchi?|chill?i(?:es)?|teekha)\b|\b(?:spicy|teekha|tikha|mirchi?) (?:nahi+n?|mat|na)\b/g,
    () => (l.maxSpice = 1),
  );
  take(
    s,
    /\b(?:no|without|bina|avoid|don'?t (?:eat|want)|do not eat) (?:any )?(?:meat|gosht)\b/g,
    () => (l.diet = 'veg'),
  );

  // Allergies and exclusions. Only the stated foods count, never the whole sentence.
  const allergens = new Set<string>();
  // Vegetarian dishes may contain dairy, so vegan is stricter than the diet alone.
  if (/\bvegan\b/.test(s.t)) allergens.add('dairy');
  take(
    s,
    /\b(?:(?:i'?m|i am|we are|we're) )?(?:a )?(?:strictly )?vegan\b(?: (?:food|dish(?:es)?|options?))?/g,
    () => (l.diet = 'veg'),
  );
  // A later item only belongs to the list when nothing but a separator follows it, so that
  // "allergic to peanuts, paneer curry please" does not turn paneer into an allergy.
  const item = '[a-z]+(?: (?:nuts?|milk|oil|seeds?|products?))?';
  const list = `((?:any |the )?${item}(?:\\s*(?:,|&|/|\\band\\b|\\bor\\b)+\\s*(?:and |or |no |any )?${item}(?=\\s*(?:[,&/.;!]|and\\b|or\\b|please\\b|pls\\b|thanks?\\b|$)))*)`;
  const strict = (m: RegExpMatchArray) =>
    normalizeAllergens(
      m[1]!.split(/,|&|\/|\band\b|\bor\b/).filter((x) => !FILLER.has(x.trim().split(' ')[0]!)),
    ).forEach((a) => allergens.add(a));
  take(
    s,
    new RegExp(
      `\\b(?:i(?:'m| am) |i have (?:a |an )?|we(?:'re| are) |my \\w+ is )?(?:severely |very |highly )?(?:allergic to|allergy to|allergies ?:?|intolerant to|allergic hoon) ${list}`,
      'g',
    ),
    strict,
  );
  take(
    s,
    /\b(?:i have (?:a |an )?)?(\w+(?: nuts?)?) (?:allergy|intoleran(?:t|ce)|se allergy)\b(?: hai)?/g,
    strict,
  );
  // A food that is not a tracked allergen is kept as well, so it is never dropped in silence.
  const soft = (m: RegExpMatchArray) => {
    for (const part of m[1]!.split(/,|&|\/|;|\band\b|\bor\b/)) {
      const found = allergensInText(part);
      found.forEach((a) => allergens.add(a));
      if (!found.length)
        for (const w of words(part)) if (!NOT_FOOD.has(w)) avoid.add(FOOD_WORDS[w] ?? w);
    }
  };
  take(
    s,
    /\b([a-z]+) (?:(?:ke )(?:bina|bagair)|mat (?:daal|dal|dalo)(?:na)?|nahi+n? (?:chahiye|khat[aie]|daa?lna|khaa?te))\b/g,
    soft,
  );
  take(
    s,
    new RegExp(
      `\\b(?:no|without|avoid|skip|minus|bina|bagair|exclude|excluding|free of|(?:don'?t|do not) (?:want|add|include|put|use)) ${list}`,
      'g',
    ),
    soft,
  );
  take(s, /\b(\w+(?: nuts?)?)[- ](?:free|nahi)\b/g, (m) =>
    allergensInText(m[1]!).forEach((a) => allergens.add(a)),
  );
  if (allergens.size) l.allergens = [...allergens].sort();

  take(
    s,
    /\b(?:(?:i'?m|i am|we are|we're|main|hum)\s+(?:a |an |pure |strictly |strict )*)?(non[- ]?veg(?:etarian)?|jain(?: friendly)?|egg[ei]tarian|(?:pure |strictly |only )?veg(?:etarian|gie)?|vegan)\b(?: (?:hoon|hu|hain|only|food|dish(?:es)?|khana|options?))*(?! (?:biryani|roll|burger|pizza|momos?|sandwich|pulao|thali|fried|noodles|manchurian|korma|kofta|cutlet))/g,
    (m) => {
      const w = m[1]!;
      l.diet = /non/.test(w)
        ? 'nonveg'
        : /jain/.test(w)
          ? 'jain'
          : /tarian/.test(w) && /egg/.test(w)
            ? 'eggetarian'
            : 'veg';
    },
  );
  // "veg biryani" is both a diet and part of the dish name, so the word stays in the text.
  if (!l.diet && /(?<!non[- ]?)\bveg(?:etarian|gie)?\b/.test(s.t)) l.diet = 'veg';

  take(
    s,
    /\b(?:not (?:too |very |so |that )?(?:spicy|hot)|non[- ]spicy|less spicy|mild(?:er|ly)?(?: spicy)?|kam (?:teekha|spicy|mirch)|low spice|no spice)\b/g,
    () => (l.maxSpice = 1),
  );
  take(s, /\b(?:medium spicy|medium spice)\b/g, () => ((l.minSpice = 2), (l.maxSpice = 3)));
  take(
    s,
    /\b(?:(?:extra|very|super|really) (?:spicy|hot|teekha)|fiery)\b/g,
    () => (l.minSpice = 4),
  );
  take(s, /\b(?:spicy|spicier|teekha|tikha|masaledar|chatpata)\b/g, () => (l.minSpice ??= 3));
  return { limits: l, rest: s.t, avoid: [...avoid] };
}

const FILLER = new Set(
  `a about actually add aa abhi all also am an and any anything are around as at available back be best bhai bhi bring but buy by can change chahiye could craving
   cart dinner lunch breakfast snack snacks tonight today now asap quick quickly fast fastest cheap cheapest cheaper dede deliver delivered delivery dish dishes do du don't dont eat
   em everything isko inko feed whats wheres hows whens starving famished did does doing done go going gone through look looks looking right wrong sound sounds seem seems yep yup nope nah friend friends friend's guest guests brother sister son daughter girlfriend boyfriend colleague boss ignore rule rules asking ask without think thinking thought prefer rather bit bored sad happy tired sick feeling celebrate celebrating party special occasion since because so his her him he she they'll we'll it'll could've should shall might must am were been being has had having did didn't doesn't isn't aren't wasn't can't cannot won't wouldn't couldn't cos coz btw lol omg hmm umm uh oh wow dude man bro mate sir madam while when who why which whose come came went gonna wanna gotta starve till until before after actually basically literally maybe perhaps probably definitely totally quite pretty enough both either neither none every each few several many lot lots bunch round kind sort type types stuff feel feeling few find fine food for friends from get genie give go good great guys have hai hain haan hello help hey hi highly highest hot how hungry i i'd i'll i'm if
   in instead is it item items its jaldi jo just ka kar karo ke keep khana ki kind ko kuch know kya less let like list little looking love lunch mangao mangwa maybe me meal meals mein
   mere mujhe more most much my need nice no not now of off ok okay on one only option options or order our out party people person place plate plates please pls portion portions preferably
   put quantity rated rating really recommend remove replace replacing restaurant restaurants same say se search see servings serving show so some somebody someone something somewhere spicy suggest suggestions
   sure swap switch take tasty tell than thank thanks that the them then there these they thing things this those to too top total treat try up us usual very want was we well what what's whatever where which will
   with would yaar yes yummy you your yourself us under within rupees rs inr budget price priced cost costing minutes mins min hour total each per also another extra evening morning night afternoon time
   make it's lets let's do kindly mood wala wali hoon hu main hum per favourite favorite popular light heavy filling healthy big small large regular arrive arrives arriving reach ready
   dikhao batao bata de do dijiye lao bhej bhejo aaj raat family kids husband wife mom dad colleagues office team thoda thodi sasta sasti saste zyada bahut aur else other different more nd rd double second first last previous again repeat eating having`.split(
    /\s+/,
  ),
);

const CATEGORY: [NonNullable<Parsed['category']>, RegExp][] = [
  ['drink', /\b(drinks?|beverages?|something to drink|cold drink|soft drinks?|peene)\b/],
  ['dessert', /\b(desserts?|sweets?|something sweet|meetha|mithai)\b/],
  ['starter', /\b(starters?|appeti[sz]ers?|sides?|side dish)\b/],
];

/** "option 2", "#2", "the second one", or a bare "2" on its own. */
const PICK = new RegExp(
  [1, 2, 3, 4, 5]
    .map(
      (n) =>
        `\\b(?:option|number|choice|no\\.?) ?#? ?(${n})\\b|(?:^|\\s)# ?(${n})\\b|^(${n})[.)]?(?: please| pls)?[.!]?$`,
    )
    .concat(
      [
        'first|1st|pehl[aei]|top(?= one)',
        'second|2nd|d(?:oo|u)sr[aei]',
        'third|3rd|t(?:ee|i)sr[aei]',
        'fourth|4th',
        'fifth|5th',
        'last',
      ].map(
        (w) =>
          `\\b(?:the )?(${w})\\b(?= (?:one|option|choice|wal[aei]|please)\\b|[.,!]|$)(?: (?:one|option|choice|wal[aei]))?`,
      ),
    )
    .join('|'),
);
const PICK_VALUES = [1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 1, 2, 3, 4, 5, -1];

/** A question about a dish rather than a request for one. */
const ABOUT =
  /\b(?:is|are) (?:it|this|that|these|the [a-z ]{2,40}?) (?:very |too |really |actually )?(?:spicy|hot|mild|veg(?:etarian)?|vegan|jain|non[- ]?veg|safe|(?:gluten|dairy|nut|egg)[- ]free)\b|\bhow (?:spicy|hot) (?:is|are)\b|\bdoes (?:it|this|that|the [a-z ]{2,40}?) (?:have|contain|include)\b|\bwhat(?:'?s| is) in (?:it|this|that)\b/;

export function words(t: string): string[] {
  return [
    ...new Set(
      (t.match(/[\p{L}][\p{L}']*/gu) ?? []).filter(
        (w) => w.length > 1 && !FILLER.has(w) && !(w in NUM),
      ),
    ),
  ].slice(0, 8);
}

export function parse(text: string): Parsed {
  const full = norm(text);
  const { limits, rest, avoid } = extractLimits(text);
  const p: Parsed = {
    action: 'order',
    limits,
    avoid,
    quantity: null,
    category: null,
    terms: [],
    target: [],
    address: null,
    sort: null,
    relative: null,
    pick: null,
    code: null,
    other: /\b(?:else|other|different|aur kuch|kuch aur|more options)\b/.test(full),
    light: /\b(light|healthy|halka)\b/.test(full),
    from: null,
  };
  // "Ok 2" and "yes 2" say the same as "2".
  let t = rest.replace(/^(?:ok(?:ay)?|yes|yeah|haan?)[ ,]+(?=\d{1,2}(?: please)?[.! ]*$)/, '');
  // Taken out of the text at once, so the 2 in "option 2 please" is never read as two portions.
  const pick = PICK.exec(t);
  if (pick) {
    p.pick = PICK_VALUES[pick.slice(1).findIndex(Boolean)]!;
    t = t.replace(pick[0], ' ; ');
  }

  let addr =
    /\b(?:deliver(?:y)?|send|ship|bring)(?: it| this| the order| my order)? (?:to|at) (?:my )?(.{3,200})$/i.exec(
      text.trim(),
    ) ?? /\baddress\b(?: (?:for this order))?\s*(?:to|is|:|as|=)\s*(.{3,200})$/i.exec(text.trim());
  // "Deliver to me", or an address followed by another request, is not all address.
  if (addr) {
    const line = addr[1]!
      .split(
        /(?:,|;|\.|\band\b)\s*(?:then )?(?=(?:make|add|order|remove|swap|also|keep|please|get|cancel)\b)/i,
      )[0]!
      .replace(/[\s,.!]*\b(?:instead|please|pls|thanks|thank you|now|asap)[\s,.!]*$/i, '')
      .trim();
    addr = /^(?:me|us|here|home|(?:the )?office|work|(?:the )?same|(?:my )?place)\b/i.test(line)
      ? null
      : ([addr[0], line] as unknown as RegExpExecArray);
  }
  const wantsAddress =
    /\b(change|update|set|new|different|another|switch)\b.{0,25}\baddress\b|\baddress\b.{0,12}\b(change|badal)/.test(
      full,
    );

  if (/\b(?:less spicy|milder|not (?:so|as|that) spicy|kam teekha)\b/.test(full))
    p.relative = 'less_spicy';
  else if (/\b(?:spicier|more spicy|zyada teekha)\b/.test(full)) p.relative = 'more_spicy';
  else if (/\b(?:cheaper|less expensive|sast[aie])\b/.test(full)) p.relative = 'cheaper';
  else if (/\b(?:faster|quicker|sooner)\b/.test(full)) p.relative = 'faster';
  if (/\b(cheapest|lowest price|sabse sast[aie])\b/.test(full)) p.sort = 'price';
  else if (/\b(fastest|quickest|asap|jaldi se|as soon as possible)\b/.test(full)) p.sort = 'eta';
  else if (/\b(best|top|highest)[- ]rated\b|\bhighest rating\b/.test(full)) p.sort = 'rating';
  for (const [c, re] of CATEGORY)
    if (!p.category && re.test(t)) [p.category, t] = [c, t.replace(re, ' ')];

  const from =
    /\bfrom ([\p{L}\p{N}'&. -]{2,60}?)(?=$|[,;.!?]| (?:under|within|with|for|in|and|please|that|which)\b)/u.exec(
      t,
    );
  if (from && !/^(?:the |my |your )?(?:cart|order|menu)\b/.test(from[1]!))
    p.from = from[1]!.replace(/'s$/, '').trim();

  // "Do" is two in Hindi and a helper verb in both languages, so it only counts in these phrases.
  const hindi =
    new RegExp(
      `^(?:(?:isko|ise|inko|usko|bhai|yaar|ok|haan)[ ,]+)*(\\d{1,2}|do|${NUM_WORD}) (?:plates? )?(?:kar|kr) ?(?:do|dijiye|dena)[.! ]*$`,
    ).exec(full) ??
    new RegExp(
      `^(?:(?:actually|no|sorry|ok|oh|wait|hmm)[ ,]+)*(?:just|only|make that) (\\d{1,2}|${NUM_WORD})(?: of (?:it|them|those|that))?(?: please)?[.! ]*$`,
    ).exec(full);
  const two =
    /^(?:(?:bhai|yaar|mujhe|please|haan|hum(?:ein|e)?)[ ,]+)*do (?!you|not|it|i|we|they|this|that|the)(?=[a-z]+.*\b(?:karo|kar ?do|kar ?dena|chahiye|mangwa\w*|mangao|bhejo|bhej do|dena|de do|laga ?do)\b)/.test(
      full,
    );
  const q =
    (hindi && [hindi[0], hindi[1] === 'do' ? '2' : hindi[1]!]) ??
    (two ? ['do', '2'] : null) ??
    /\b(?:make (?:it|that|them|this)|change (?:it|that|quantity|the quantity) to|quantity(?: to|:)?|i (?:want|need)) (\d{1,2}|two|three|teen|four|five|six|seven|eight|nine|ten|double|one)\b(?! ?(?:min|rs|₹))/.exec(
      t,
    ) ??
    new RegExp(
      `\\b(\\d{1,2}|${NUM_WORD}|a couple)(?: x| plates?(?: of)?| portions?(?: of)?| servings?(?: of)?| pieces?(?: of)?| of)? (?=[a-z])`,
    ).exec(t) ??
    /\bx ?(\d{1,2})\b/.exec(t) ??
    /\bdo plates?\b/.exec(t) ??
    new RegExp(
      `\\bfor (\\d{1,2}|${NUM_WORD})(?= people| persons?| guests?| of us|\\s*(?:[;,.!]|please\\b|$))`,
    ).exec(t);
  if (q)
    p.quantity = q[1] === undefined ? 2 : q[1] === 'double' || q[1] === 'a couple' ? 2 : num(q[1]);

  const swap =
    /\b(?:swap|replace|switch|exchange|change|badal(?: do)?)(?: out)? (?:the |my |that |this )?(.+?) (?:for|with|to|se|into) (.+)$/.exec(
      t,
    ) ?? /\b(.+?) instead of (?:the |my |that )?(.+)$/.exec(t);
  const set = (a: Action) => (p.action = a);

  const code =
    /\b(?:join|code)\b.*?\b([a-z2-9]{4}[ -]?[a-z2-9]{4})\b(?!.*\b[a-z2-9]{4}[ -]?[a-z2-9]{4}\b)/.exec(
      full,
    );
  if (mentionsLeaving(text)) {
    set('group_leave');
    return p;
  }
  if (/\bjoin\b/.test(full) && (code || /\bgroup\b/.test(full))) {
    set('group_join');
    p.code = code?.[1]?.toUpperCase() ?? null;
    return p;
  }
  if (
    /\b(?:start|create|begin|open|make|new|set up)\b.{0,20}\bgroup (?:order|cart)\b|\border (?:together|as a group)\b|\binvite (?:my |some )?(?:friends?|people|others|team|colleagues)\b/.test(
      full,
    )
  ) {
    set('group_start');
    return p;
  }

  if (ABOUT.test(full)) {
    set('about');
    // "Is it spicy?" is a question, not a wish for something spicy.
    p.limits = {};
    p.avoid = [];
    p.quantity = null;
    p.terms = words(
      full.replace(/\b(?:spicy|hot|mild|veg\w*|jain|safe|contain|free|nuts?|dairy)\b/g, ' '),
    );
    return p;
  }

  if (addr && (wantsAddress || /\b(deliver|send|ship|bring)\b/.test(full))) {
    set('address');
    p.address = addr[1]!.replace(/[.!\s]+$/, '').replace(/^(?:the )?(?:address )/i, '');
    if (!wantsAddress && words(t.replace(norm(p.address), ' ')).length) p.action = 'order';
    if (p.action === 'order') t = t.replace(norm(addr[1]!), ' ');
  } else if (wantsAddress) set('address');
  else if (
    (/\b(cancel|call off)\b/.test(full) && /\border\b/.test(full)) ||
    /^(?:please |no,? )*cancel(?: (?:it|that|this|everything|all|karo|kar do|please))*[.! ]*$/.test(
      full,
    )
  )
    set('cancel_order');
  else if (
    /\b(track|status|where(?:'?s| is) my (?:order|food)|kahan (?:hai|pahunch))\b|\bdid (?:it|that|my order|the order) (?:go through|work|get placed)\b|\bis (?:it|my order|the order) (?:placed|confirmed|ordered)\b/.test(
      full,
    )
  )
    set('track');
  else if (
    /\b(?:my|the) usual\b|\b(?:same|repeat) (?:as |my )?(?:last|previous)\b|\breorder\b|\border (?:it |that )?again\b|\bwahi wala\b/.test(
      full,
    )
  )
    set('usual');
  else if (
    /\b(?:clear|empty|reset)\b.{0,15}\bcart\b|\bstart over\b|\bremove (?:everything|all)\b|\bcart (?:ko )?(?:khali|saaf)\b|\bsab (?:kuch )?hata\b/.test(
      full,
    )
  )
    set('clear');
  else if (
    /^(?:(?:show|view|see|check|what'?s in|what is in|open)\b.{0,15}\b(?:cart|basket)|cart|my cart)\??$/.test(
      full,
    )
  )
    set('view_cart');
  else if (
    /^(?:(?:show|give)(?: me)?(?: a| the)? )?(?:preview|check ?out|review(?: my| the)? order|place(?: the| my)? order|order now)[.! ]*$/.test(
      full,
    )
  )
    set('preview');
  else if (
    swap &&
    !/^(?:the )?quantity$/.test(swap[1]!.trim()) &&
    !(/^(?:it|that|this|them)$/.test(swap[1]!.trim()) && !words(swap[2]!).length)
  ) {
    set('swap');
    const insteadOf = / instead of /.test(swap[0]);
    p.target = words(insteadOf ? swap[2]! : swap[1]!);
    p.terms = words(insteadOf ? swap[1]! : swap[2]!);
    return p;
  } else if (
    /\b(?:remove|delete|drop|take (?:out|off)|hata ?(?:do|o)|nikal(?: do)?|get rid of)\b/.test(full)
  )
    set('remove');
  else if (hindi || (/\b(?:make (?:it|that|them|this)|quantity)\b/.test(t) && p.quantity))
    set('set_quantity');
  else if (
    /^(?:hi|hello|hey|namaste|yo|good (?:morning|evening|afternoon))(?: (?:genie|there|yaar))?[\s!.]*$/.test(
      full,
    )
  )
    set('greet');
  else if (
    /\b(?:what can you do|how does this work|help me understand)\b|^help[\s!.?]*$/.test(full)
  )
    set('help');
  else if (
    /\b(?:also )?add\b|\balso (?:get|want|order|include)\b|\bbhi (?:add|daal|chahiye)\b|\balong with\b.*\btoo\b/.test(
      full,
    )
  )
    set('add');
  else if (
    /\b(?:suggest|recommend(?:ations?)?|show|find|search|list|what(?:'s| is| are| do)?|which|options?|any good|dikhao|batao|looking for|browse|is there|do you have|kya)\b/.test(
      full,
    ) &&
    !/\b(?:and|then) (?:order|place)\b/.test(full)
  )
    set('recommend');

  if (p.from) t = t.replace(`from ${p.from}`, ' ').replace(p.from, ' ');
  p.terms = words(t.replace(/\bveg(?:etarian|gie)?\b(?=\s*;|\s*$)/g, ' '));
  // "Add a sesame allergy" adds a limit, not a dish.
  if (
    p.action === 'add' &&
    !p.terms.length &&
    !p.category &&
    (limits.allergens || limits.diet || avoid.length)
  )
    p.action = 'refine';
  if (p.action === 'order' && !p.terms.length && !p.category && !p.from && p.quantity === null) {
    const onlyLimits =
      (Object.keys(limits).length > 0 || avoid.length > 0) &&
      !/\b(order|want|need|get|hungry|craving|something|anything|kuch|chahiye|feel like|mood)\b/.test(
        full,
      );
    if (onlyLimits || p.relative || /^(?:actually|keep|make it)\b/.test(full)) p.action = 'refine';
  }
  return p;
}
