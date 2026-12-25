import type { CartView } from '../services/cart.js';
import type { OrderView } from '../services/orders.js';
import { allergenLabel, clean, unreported } from '../domain/allergens.js';
import { mealTime } from '../domain/mealtime.js';
import { HIGH_VALUE_PAISE, MAX_QUANTITY, rupees, SERVICE_FEE_PAISE } from '../domain/pricing.js';
import { isConfirmation, isDecline, mentionsCancel, type Parsed, norm, words } from './nlu.js';
import {
  type DishView,
  type Option,
  type SearchResult,
  type Session,
  toOption,
} from './session.js';

/**
 * The deterministic engine. It plans tool calls from the parsed request with no language
 * model, and is used when no model is configured or when the model is unreachable.
 */
const rs = (n: number) => `₹${n.toLocaleString('en-IN')}`;
type Item = CartView['items'][number];

const CATEGORY_TERMS: Record<NonNullable<Parsed['category']>, string[]> = {
  drink: [
    'beverage',
    'drink',
    'lassi',
    'soda',
    'juice',
    'chai',
    'coffee',
    'shake',
    'cola',
    'lime',
    'tea',
    'buttermilk',
    'chaas',
  ],
  dessert: [
    'dessert',
    'sweet',
    'gulab',
    'kulfi',
    'ice cream',
    'cake',
    'halwa',
    'kheer',
    'brownie',
    'rasmalai',
    'jalebi',
    'payasam',
  ],
  starter: [
    'starter',
    'appetizer',
    'snack',
    'side',
    'tikka',
    'fries',
    'pakora',
    'samosa',
    'roll',
    '65',
  ],
};
const inCategory = (d: DishView, c: NonNullable<Parsed['category']>) => {
  const text = ` ${clean(`${d.category ?? ''} ${d.cuisine ?? ''} ${d.name}`)} `;
  return CATEGORY_TERMS[c].some((t) => text.includes(` ${t}`));
};
const matches = (text: string, terms: string[]) => {
  const t = ` ${clean(text)} `;
  return terms.filter((w) => t.includes(` ${w.length > 3 ? w.replace(/(es|s)$/, '') : w}`)).length;
};
const describe = (o: Option) =>
  `**${o.name}** from ${o.restaurant}: ${rs(o.price)}, about ${o.eta_minutes} min${o.rating ? `, rated ${o.rating}` : ''}`;

export async function runRules(s: Session, p: Parsed): Promise<string> {
  const reply = await answer(s, p);
  return [...s.notes, reply].join(' ');
}

async function answer(s: Session, p: Parsed): Promise<string> {
  const st = s.state;
  if (st.asked === 'address' && p.action !== 'address') {
    if (
      /\d|road|street|nagar|colony|block|sector|floor|apartment|layout|lane|park|marg/i.test(
        s.userText,
      )
    ) {
      p = { ...p, action: 'address', address: s.userText.trim() };
    }
  }
  st.asked = null;
  const proposed = st.switch_to;
  st.switch_to = null;
  if (isDecline(s.userText) && !mentionsCancel(s.userText))
    return "No problem, I've left your cart as it is. What would you like?";
  if (isConfirmation(s.userText)) {
    if (proposed) {
      const emptied = await s.call('clear_cart');
      if (!emptied.ok) return emptied.error.message;
      return addAndPreview(s, proposed.option, proposed.quantity, '');
    }
    const c = await s.call<CartView>('view_cart');
    if (c.ok && c.data.items.length)
      return preview(s, 'Here is the order as it stands, so you can check it first.');
    return 'There is nothing waiting for a yes. What would you like to eat?';
  }

  if (p.action !== 'address' && (p.quantity ?? 0) > MAX_QUANTITY)
    return `I can order up to ${MAX_QUANTITY} of one dish at a time. How many would you like?`;
  // An address given along with something else is set first, so that no bill shows the old one.
  if (p.address && p.action !== 'address') {
    const r = await s.call<CartView>('set_delivery_address', { line: p.address });
    if (!r.ok) return r.error.message;
    s.notes.add(`I'll deliver to ${r.data.delivery_address.line}.`);
  }

  switch (p.action) {
    case 'about':
      return about(s, p);
    case 'greet':
    case 'help':
      return 'Hi, I\'m Genie. Tell me what you feel like eating, with any budget, time limit or allergies, for example "something spicy under ₹300 in 30 minutes, no peanuts". I will show you the full order before anything is placed.';
    case 'view_cart': {
      const c = await s.call<CartView>('view_cart');
      return c.ok ? cartText(c.data) : c.error.message;
    }
    case 'clear': {
      const c = await s.call<CartView>('clear_cart');
      if (!c.ok) return c.error.message;
      return isGuestIn(c.data)
        ? `Your dishes are out of ${c.data.group!.host}'s group order. What would you like instead?`
        : 'Your cart is empty now. What would you like instead?';
    }
    case 'preview':
      return preview(s, '');
    case 'track':
      return track(s);
    case 'cancel_order':
      return cancel(s);
    case 'address': {
      if (!p.address) {
        st.asked = 'address';
        return 'What address should I deliver this order to?';
      }
      const r = await s.call<CartView>('set_delivery_address', { line: p.address });
      if (!r.ok) return r.error.message;
      return r.data.items.length
        ? preview(s, `I'll deliver to ${r.data.delivery_address.line}.`)
        : `Done. This order will go to ${r.data.delivery_address.line}.`;
    }
    case 'group_start': {
      const r = await s.call<CartView>('start_group_order');
      if (!r.ok) return r.error.message;
      return `Your group order is open. Share this code: **${r.data.group!.invite_code}** (it works for three hours). People join with it in Twiggy or by telling Genie "join ${r.data.group!.invite_code}". Each dish is checked against the diet and allergies of whoever adds it, and only you can place the order.`;
    }
    case 'group_join': {
      if (!p.code) return 'What is the 8-character group code? Say "join" followed by the code.';
      const r = await s.call<CartView>('join_group_order', { code: p.code });
      if (!r.ok) return r.error.message;
      return `You're in ${r.data.group!.host}'s group order.${r.data.items.length ? ` ${cartText(r.data)}` : ''}\n\nWhat would you like? I'll check it against your own diet and allergies.`;
    }
    case 'group_leave': {
      const r = await s.call<CartView>('leave_group_order');
      if (!r.ok) return r.error.message;
      return `Done, that group order is finished for you.${r.data.items.length ? ` Your own cart:\n${cartText(r.data)}` : ''}`;
    }
    case 'usual':
      return usual(s, p);
    case 'remove':
    case 'set_quantity':
      return edit(s, p);
    case 'swap':
      return swap(s, p);
    case 'refine':
      return refine(s, p);
    default: {
      const picked = pickOption(s, p);
      if (picked) return addAndPreview(s, picked, p.quantity ?? st.wanted ?? 1, '');
      if (p.pick !== null && st.stage === 'RECOMMENDING' && st.options.length && !p.terms.length) {
        offer(s);
        return `There ${st.options.length === 1 ? 'is only one suggestion' : `are only ${st.options.length} suggestions`}:\n${listText(st.options)}\nWhich one should I add?`;
      }
      // "The first one", after it has been added, does not mean a second portion.
      if (
        p.pick !== null &&
        !p.terms.length &&
        p.quantity === null &&
        st.stage !== 'RECOMMENDING'
      ) {
        const c = await s.call<CartView>('view_cart');
        const mine = c.ok ? c.data.items.filter((i) => i.yours).map((i) => i.name) : [];
        if (mine.length)
          return preview(
            s,
            `${mine.join(' and ')} ${mine.length > 1 ? 'are' : 'is'} already in your cart. For a different dish, tell me its name.`,
          );
      }
      const bare =
        !p.terms.length && !p.category && !p.from && p.pick === null && p.quantity !== null;
      // "2 plates" with a cart open changes what is in it.
      if (bare && p.action === 'order' && st.stage !== 'RECOMMENDING')
        return edit(s, { ...p, action: 'set_quantity' });
      return find(s, p);
    }
  }
}

/** Limits remembered from earlier in the conversation, as search filters. */
function filters(s: Session): Record<string, unknown> {
  const l = s.state.limits;
  return {
    ...(l.diet ? { diet: l.diet } : {}),
    ...(l.nonveg_only ? { nonveg_only: true } : {}),
    ...(l.allergens?.length ? { allergens: l.allergens } : {}),
    ...(l.max_total ? { max_price: l.max_total } : {}),
    ...(l.max_eta_minutes ? { max_eta_minutes: l.max_eta_minutes } : {}),
    ...(l.min_spice != null ? { min_spice: l.min_spice } : {}),
    ...(l.max_spice != null ? { max_spice: l.max_spice } : {}),
    ...(l.min_rating != null ? { min_rating: l.min_rating } : {}),
  };
}

/** Resolves "the second one", "the chole" or a tapped suggestion against what was last shown. */
function pickOption(s: Session, p: Parsed): Option | null {
  const opts = s.state.options;
  if (!opts.length || s.state.stage !== 'RECOMMENDING') return null;
  if (p.pick !== null) return opts.at(p.pick < 0 ? p.pick : p.pick - 1) ?? null;
  if (p.action === 'recommend') return null;
  const t = norm(s.userText);
  const exact = opts.filter((o) => t.includes(norm(o.name)));
  if (exact.length) return exact.sort((a, b) => b.name.length - a.name.length)[0]!;
  if (!p.terms.length || Object.keys(p.limits).length) return null;
  const hits = opts.filter((o) => matches(`${o.name} ${o.restaurant}`, p.terms) === p.terms.length);
  return hits.length === 1 ? hits[0]! : null;
}

interface Found {
  d: DishView;
  o: Option;
  /** What `quantity` of this dish would cost, fees included. */
  total: number;
}
type Hidden = SearchResult['hidden_matches'];

/**
 * Searches, then orders or offers what was found. `elsewhere` looks beyond the restaurant the cart
 * is tied to, with extra filters such as a price to beat.
 */
async function find(
  s: Session,
  p: Parsed,
  elsewhere: Record<string, unknown> | null = null,
): Promise<string> {
  const st = s.state;
  if (p.other && !p.terms.length && !p.category && st.search)
    p = { ...p, terms: st.search.terms, category: st.search.category };
  const before = st.options;
  const shown = new Set(p.other ? before.map((o) => baseName(o.name)) : []);
  let repeats = 0;
  let unmatched: string[] = [];
  const cartNow = await s.call<CartView>('view_cart');
  const cart = cartNow.ok && cartNow.data.items.length ? cartNow.data : null;
  // A guest cannot replace what others chose, so only the group's restaurant is worth searching.
  if (cart && isGuestIn(cart)) {
    const from = p.from && words(p.from).length ? clean(p.from) : null;
    return from && !clean(cart.restaurant!.name).includes(from)
      ? groupIsFrom(cart)
      : addFromCurrent(s, p, cart);
  }
  // Once a cart exists, more food has to come from the same kitchen.
  if (cart?.restaurant && !elsewhere && (p.action === 'add' || p.category) && !p.from)
    return addFromCurrent(s, p, cart);

  st.search = {
    terms: p.terms,
    category: p.category,
    from: p.from,
    quantity: p.quantity,
    light: p.light,
  };
  let within: Place | null = null;
  if (p.from) {
    const place = await findPlace(s, p.from);
    if (typeof place === 'string') return place;
    if (place && 'terms' in place) p = { ...p, terms: [...new Set([...p.terms, ...place.terms])] };
    else within = place;
  }
  const quantity = p.quantity ?? 1;
  const stated = st.limits.max_total ?? null;
  const usual = s.tastes.budget;
  const { max_price: _drop, ...limits } = filters(s);
  const { max_price: cap, ...narrower } = (elsewhere ?? {}) as { max_price?: number };
  const base: Record<string, unknown> = { ...limits, ...narrower };
  let hidden: Hidden | null = null;

  /** Searches once and works out what the requested quantity would really cost. */
  async function look(over: boolean, extra: Record<string, unknown> = {}): Promise<Found[]> {
    const ceiling = stated ?? (over ? Infinity : usual);
    const each = Math.min(
      Math.floor((ceiling - rupees(SERVICE_FEE_PAISE)) / quantity),
      cap ?? Infinity,
    );
    if (each < 1) return [];
    const query = [
      ...p.terms,
      ...(p.category === 'dessert' ? ['dessert'] : []),
      ...(within ? [within.name] : []),
    ].join(' ');
    const r = await s.call<SearchResult>('search_restaurants', {
      ...base,
      ...(Number.isFinite(each) ? { max_price: each } : {}),
      ...(over || ceiling > usual ? { include_over_budget: true } : {}),
      ...(p.sort ? { sort: p.sort } : {}),
      ...(query ? { query } : {}),
      limit: p.category || quantity > 1 || within ? 50 : 20,
      ...extra,
    });
    if (!r.ok) throw new ToolFailure(r.error.message);
    if (!Object.keys(extra).length) hidden = r.data.hidden_matches;
    unmatched = r.data.unmatched_words;
    if (r.data.corrected_words.length) {
      const fix = new Map(r.data.corrected_words.map((w) => [w.from, w.to]));
      p = { ...p, terms: p.terms.map((t) => fix.get(t) ?? t) };
      if (st.search) st.search.terms = p.terms;
      for (const [from, to] of fix) s.notes.add(`I read "${from}" as "${to}".`);
    }
    const seen = new Set<string>();
    return r.data.restaurants
      .filter((x) => !within || x.restaurant_id === within.id)
      .flatMap((x) =>
        x.matching_dishes.map((d) => ({
          d,
          o: toOption(d, x.name),
          total: d.price * quantity + x.delivery_fee + rupees(SERVICE_FEE_PAISE),
        })),
      )
      .filter(
        (f) =>
          f.total <= ceiling &&
          !unwanted(s, f.d) &&
          (!p.category || inCategory(f.d, p.category)) &&
          !(shown.has(baseName(f.o.name)) && ++repeats),
      )
      .sort(byTaste(s, p))
      .filter((f) => {
        // Menus repeat the same dish in several sizes and prices; one of them is enough in a list.
        const key = `${f.o.restaurant_id}|${baseName(f.o.name)}`;
        return !seen.has(key) && seen.add(key);
      });
  }
  const isFull = (f: Found) =>
    f.d.full_match ||
    matches(
      `${f.d.name} ${f.d.cuisine ?? ''} ${f.d.category ?? ''} ${f.d.ingredients.join(' ')}`,
      p.terms,
    ) === p.terms.length;

  let list: Found[] = [];
  const vague =
    !p.terms.length &&
    !p.category &&
    !p.from &&
    !p.sort &&
    !p.light &&
    p.quantity === null &&
    !Object.keys(st.limits).length;
  // With nothing else to go on, the time of day decides what comes first. It is never a filter.
  const now = mealTime(new Date());
  const byClock = vague && !s.tastes.cuisines.length ? now.cuisine : null;
  let clockUsed = false;
  let close: Found[] = [];
  try {
    // Something light, or a saved favourite cuisine, is tried first when no dish was named.
    if (!p.terms.length && !p.sort && !p.category && !within) {
      const first = p.light ? ['Healthy'] : s.tastes.cuisines.slice(0, 2);
      for (const cuisine of byClock ? [byClock] : first) {
        list = await look(false, { cuisine });
        clockUsed = byClock !== null && list.length > 0;
        if (list.length) break;
      }
    }
    if (!list.length) {
      const found = await look(false);
      list = found.filter(isFull);
      close = found;
    }
    if (!list.length && stated === null) {
      const found = await look(true);
      list = found.filter(isFull).sort((a, b) => a.total - b.total);
      if (!close.length) close = found.sort((a, b) => a.total - b.total);
    }
  } catch (e) {
    if (e instanceof ToolFailure) return e.message;
    throw e;
  }
  st.wanted = p.quantity;
  if (!list.length && repeats) {
    st.options = before;
    offer(s);
    return `That was everything I have${p.terms.length ? ` for ${p.terms.join(' ')}` : ''} that fits you:\n${listText(before)}\nWould you like one of these, or a different dish?`;
  }
  if (!list.length) return nothingFound(s, p, base, close, hidden, within, unmatched);

  const options = list.map((f) => f.o);
  st.options = options.slice(0, 5);
  const wantsOrder = p.action === 'order' || p.action === 'add';
  if (wantsOrder && vague) {
    offer(s);
    return `What are you in the mood for? ${clockUsed ? `It's ${now.name}, so here are some ${byClock} picks` : 'A few well-rated picks'}:\n${listText(st.options)}`;
  }
  if (wantsOrder) {
    if (cart && cart.restaurant?.restaurant_id !== options[0]!.restaurant_id) {
      offer(s);
      return proposeSwitch(s, options[0]!, quantity, cart, options.slice(1, 3));
    }
    const others = options.slice(1, 3);
    return addAndPreview(
      s,
      options[0]!,
      quantity,
      others.length
        ? `Other options: ${others.map((o) => `${o.name} (${o.restaurant}, ${rs(o.price)})`).join('; ')}.`
        : '',
    );
  }
  offer(s);
  return `These fit what you asked for:\n${listText(st.options)}\nWhich one should I add?`;
}
class ToolFailure extends Error {}
/** "Pani Puri (Large)" and "Pani Puri (Combo)" are the same choice as far as a short list goes. */
const baseName = (n: string) => n.replace(/\s*\([^)]*\)\s*$/, '');

/** Puts the current options in front of the user. */
function offer(s: Session) {
  s.setStage('RECOMMENDING');
  s.emit({ type: 'options', options: s.state.options });
}

interface Place {
  id: string;
  name: string;
}
/** "from X": a restaurant, a cuisine ("from a Chinese place"), nothing in particular, or a miss to report. */
async function findPlace(
  s: Session,
  from: string,
): Promise<Place | { terms: string[] } | null | string> {
  const named = clean(from).split(' ');
  const wanted = words(from);
  if (!wanted.length) return null;
  const r = await s.call<SearchResult>('search_restaurants', {
    query: from,
    include_over_budget: true,
    limit: 50,
  });
  if (!r.ok) return r.error.message;
  const has = (text: string, all: string[]) => {
    const t = clean(text).split(' ');
    return all.every((w) => t.includes(w) || t.includes(w.replace(/s$/, '')));
  };
  const places = r.data.restaurants;
  const hit = places.find((x) => has(x.name, named));
  if (hit) return { id: hit.restaurant_id, name: hit.name };
  if (places.some((x) => x.cuisines.some((c) => has(c, wanted)))) return { terms: wanted };
  // A name that is not on file is reported, never swapped for a similar one.
  const similar = places
    .filter((x) => wanted.some((w) => clean(x.name).split(' ').includes(w)))
    .slice(0, 3)
    .map((x) => x.name);
  const picks = await s.call<SearchResult>('search_restaurants', { limit: 20 });
  const seen = new Set<string>();
  s.state.options = s.state.options
    .filter((o) => !seen.has(o.restaurant_id) && seen.add(o.restaurant_id))
    .slice(0, 3);
  const lead = `I can't find an open restaurant called "${from}" in ${r.data.city} with anything that suits you.${similar.length ? ` Similar names here: ${similar.join(', ')}.` : ''}`;
  if (!picks.ok || !s.state.options.length)
    return `${lead} Which restaurant or dish would you like?`;
  offer(s);
  return `${lead} Some well-rated dishes elsewhere that fit you:\n${listText(s.state.options)}\nShall I add one of these, or did you mean another restaurant?`;
}

/** With no dish named, dishes close to the usual spice level go first. */
function byTaste(s: Session, p: Parsed) {
  const base = rank(p);
  const usual = s.tastes.spice_level;
  if (p.terms.length || p.sort || p.from || usual === null) return base;
  const score = (d: DishView) =>
    d.spice_level !== null && Math.abs(d.spice_level - usual) <= 1 ? 1 : 0;
  return (a: { d: DishView }, b: { d: DishView }) => score(b.d) - score(a.d) || base(a, b);
}
const listText = (o: Option[]) => o.map((x, i) => `${i + 1}. ${describe(x)}`).join('\n');
function rank(p: Parsed) {
  const name = (d: DishView) => matches(d.name, p.terms);
  return ({ d: a }: { d: DishView }, { d: b }: { d: DishView }) =>
    p.sort === 'price'
      ? a.price - b.price
      : p.sort === 'eta'
        ? a.eta_minutes - b.eta_minutes
        : name(b) - name(a) || (b.rating ?? 0) - (a.rating ?? 0) || a.price - b.price;
}

const unreportedText = (silent: string[]) => {
  const what = silent.map(allergenLabel).join(' or ');
  return `Restaurants on Twiggy don't report ${what}, so I can't confirm that any dish is free of it and I won't add one. Please ask a restaurant directly before ordering.`;
};

/** Says why the request cannot be met, then offers the closest things that are allowed. */
async function nothingFound(
  s: Session,
  p: Parsed,
  base: Record<string, unknown>,
  close: Found[],
  hidden: Hidden | null,
  within: Place | null,
  unmatched: string[],
): Promise<string> {
  const l = s.state.limits;
  const what = p.terms.join(' ') || (p.category ?? 'dish');
  const quantity = p.quantity ?? 1;
  const c = s.cart?.limits;
  const allergies = (c?.allergens ?? []).join(', ').replace(/_/g, ' ');
  const where = within
    ? ` at ${within.name}`
    : ` in ${s.cart?.delivery_address.city ?? 'your city'}`;

  // Time, spice and rating limits can be loosened by the user, so say what each one is hiding.
  const relax: [string[], string][] = [
    [['max_eta_minutes'], `within ${base.max_eta_minutes as number} minutes`],
    [['min_spice', 'max_spice'], 'at that spice level'],
    [['min_rating'], 'with that rating'],
  ];
  if (hidden?.other_limits || !p.terms.length)
    for (const [keys, label] of relax) {
      if (!keys.some((k) => k in base)) continue;
      const args = Object.fromEntries(Object.entries(base).filter(([k]) => !keys.includes(k)));
      const r = await s.call<SearchResult>('search_restaurants', {
        ...args,
        ...(l.max_total ? { max_price: Math.floor(l.max_total / quantity) } : {}),
        ...(p.terms.length ? { query: p.terms.join(' ') } : {}),
        limit: 10,
      });
      const options = r.ok
        ? r.data.restaurants
            .flatMap((x) => x.matching_dishes.map((d) => ({ d, o: toOption(d, x.name) })))
            .filter(
              (f) =>
                matches(`${f.d.name} ${f.d.cuisine ?? ''}`, p.terms) === p.terms.length &&
                (!p.category || inCategory(f.d, p.category)),
            )
            .map((f) => f.o)
        : [];
      if (!options.length) continue;
      s.state.options = options.slice(0, 3);
      offer(s);
      return `I couldn't find any ${what} ${label} that also fits your other limits. Without that limit there is:\n${listText(s.state.options)}\nShall I go with one of these?`;
    }

  const why: string[] = [];
  const silent = unreported(c?.allergens ?? []);
  if (silent.length) return unreportedText(silent);
  if (hidden?.allergies)
    why.push(
      `Every ${p.terms.length ? `${what} dish` : what}${where} contains, or may contain, something you are allergic to (${allergies}), so I won't add one.`,
    );
  else if (hidden?.diet) why.push(`The ${what} dishes${where} don't fit your ${c?.diet} diet.`);
  else if (l.max_total && (hidden?.budget || hidden?.other_limits))
    why.push(
      `No ${what}${where} comes in at ${rs(l.max_total)} or less${quantity > 1 ? ` for ${quantity}` : ''} once delivery and service fees are added.`,
    );
  else if (unmatched.length)
    why.push(`Nothing on Twiggy's menus matches "${unmatched.join(' ')}", so I won't guess.`);
  else
    why.push(
      `No open restaurant${where} has ${p.category ? `a ${what}` : p.terms.length ? what : 'anything like that'} on the menu right now.`,
    );

  // Close matches share at least one word with the request; failing that, anything well rated.
  let near = close;
  if (!near.length && !within) {
    const r = await s.call<SearchResult>('search_restaurants', { ...base, limit: 20 });
    if (r.ok)
      near = r.data.restaurants.flatMap((x) =>
        x.matching_dishes.map((d) => ({
          d,
          o: toOption(d, x.name),
          total: d.price * quantity + x.delivery_fee + rupees(SERVICE_FEE_PAISE),
        })),
      );
  }
  const dishNames = new Set<string>();
  near = near
    .filter((f) => !dishNames.has(baseName(f.o.name)) && dishNames.add(baseName(f.o.name)))
    .filter((f) => !l.max_total || f.total <= l.max_total)
    .slice(0, 3);
  s.state.options = near.map((f) => f.o);
  if (!near.length) {
    s.setStage('RECOMMENDING');
    return `${why.join(' ')} ${
      hidden?.allergies || hidden?.diet
        ? "I won't relax your diet or allergies, but you can try another dish."
        : 'Would you like to try another dish, or change the limit?'
    }`;
  }
  offer(s);
  const low = Math.min(...near.map((f) => f.total));
  const amount =
    quantity > 1
      ? ` ${quantity} portions would come to ${rs(low)} or more with fees.${
          low > s.tastes.budget && !l.max_total
            ? ` That is above your usual ${rs(s.tastes.budget)} budget${low > rupees(HIGH_VALUE_PAISE) ? ' and above ₹2,000, so I will ask you to confirm the amount again before ordering' : ', so I will check with you before ordering'}.`
            : ''
        }`
      : '';
  return `${why.join(' ')} ${close.length ? 'The closest I have that fits you' : 'Some well-rated dishes that fit you'}:\n${listText(s.state.options)}\n${amount ? `${amount.trim()} ` : ''}Would you like one of these instead?`;
}

async function addAndPreview(
  s: Session,
  o: Option,
  quantity: number,
  after: string,
): Promise<string> {
  // A model-free engine may try the next option, but only for reasons that are not the user's to decide.
  const r = await s.call<CartView>('add_to_cart', { dish_id: o.dish_id, quantity });
  if (!r.ok) {
    s.state.wanted = quantity;
    if (r.error.code === 'CART_RESTAURANT_CONFLICT') {
      const c = await s.call<CartView>('view_cart');
      if (c.ok && isGuestIn(c.data)) return groupIsFrom(c.data);
      if (c.ok) return proposeSwitch(s, o, quantity, c.data, []);
    }
    return `I couldn't add ${o.name}: ${r.error.message}`;
  }
  s.state.focus = o.dish_id;
  s.state.wanted = null;
  return preview(s, `I've added ${quantity > 1 ? `${quantity} x ` : ''}${describe(o)}.`, after);
}

/** One order comes from one restaurant, so a dish from another means replacing the cart. Always ask. */
/** In someone else's group, with dishes in the cart that are not this user's to remove. */
const isGuestIn = (c: CartView) => c.group?.role === 'member' && c.items.some((i) => !i.yours);
const groupIsFrom = (c: CartView) =>
  `${c.group!.host}'s group is ordering from ${c.restaurant!.name}, and one order can only come from one restaurant. What would you like from there? You can also leave the group and order on your own.`;

function proposeSwitch(
  s: Session,
  option: Option,
  quantity: number,
  cart: CartView,
  others: Option[],
): string {
  s.state.switch_to = { option, quantity };
  const more = others.length
    ? ` Other options: ${others.map((o) => `${o.name} (${o.restaurant}, ${rs(o.price)})`).join('; ')}.`
    : '';
  return `I found ${describe(option)}.${more}\nOne order can only come from one restaurant, so this would replace your cart (${cart.items.map((i) => `${i.quantity} x ${i.name}`).join(', ')} from ${cart.restaurant!.name}). Shall I switch?`;
}

async function addFromCurrent(s: Session, p: Parsed, cart: CartView): Promise<string> {
  const name = cart.restaurant!.name;
  // Asking for a drink does not mean a spicy drink: taste limits belong to the main dish.
  const base = filters(s);
  const price = p.limits.maxPrice;
  const items = await suitable(s, cart.restaurant!.restaurant_id, base);
  const inCart = new Set(cart.items.map((i) => i.dish_id));
  let c = items.filter(
    (d) => (p.category ? inCategory(d, p.category) : true) && (price ? d.price <= price : true),
  );
  if (p.terms.length)
    c = c.filter((d) => matches(`${d.name} ${d.category ?? ''}`, p.terms) === p.terms.length);
  else c = c.filter((d) => !inCart.has(d.dish_id));
  if (p.limits.minSpice) c = c.filter((d) => (d.spice_level ?? 0) >= p.limits.minSpice!);
  if (!c.length && isGuestIn(cart)) {
    const rest = items
      .filter((d) => !inCart.has(d.dish_id))
      .sort((a, b) => rank(p)({ d: a }, { d: b }));
    if (!rest.length)
      return `Nothing else at ${name} suits you. Ask ${cart.group!.host} about another restaurant, or leave the group to order on your own.`;
    s.state.options = rest.slice(0, 3).map((d) => toOption(d, name));
    offer(s);
    return `The group is ordering from ${name}, which has no ${p.terms.join(' ') || p.category || 'dish like that'} that suits you. These do:\n${listText(s.state.options)}\nWould you like one of these?`;
  }
  if (!c.length) {
    const what = p.terms.join(' ') || p.category || 'other dish';
    return `${name} has no ${what} that fits your order. ${await find(s, { ...p, action: 'order' }, {})}`;
  }
  c.sort((a, b) => rank(p)({ d: a }, { d: b }));
  const limit = cart.limits.max_total ?? cart.limits.budget;
  const room = limit - spent(cart);
  const qty = p.quantity ?? 1;
  const cheapest = [...c].sort((a, b) => a.price - b.price)[0]!;
  // The usual budget may be exceeded, because the preview says so and asks. A stated limit may not.
  const pick =
    c.find((d) => d.price * qty <= room) ?? (cart.limits.max_total === null ? cheapest : null);
  if (!pick)
    return `The ${cheapest.name} at ${rs(cheapest.price)} would take you over your ${rs(limit)} limit; you have ${rs(Math.max(0, room))} left.`;
  return addAndPreview(s, toOption(pick, name), qty, '');
}
async function suitable(
  s: Session,
  restaurantId: string,
  base: Record<string, unknown>,
): Promise<DishView[]> {
  const r = await s.call<{ items: DishView[] }>('get_menu', {
    restaurant_id: restaurantId,
    only_suitable: true,
    ...(base.diet ? { diet: base.diet } : {}),
  });
  return r.ok ? r.data.items.filter((d) => !unwanted(s, d)) : [];
}
/** Names something the user asked to leave out. */
const unwanted = (s: Session, d: DishView) =>
  matches(`${d.name} ${d.ingredients.join(' ')}`, s.state.limits.avoid ?? []) > 0;

/** What counts toward this user's limit: the whole order, or their own dishes in someone else's group. */
const spent = (c: CartView) =>
  c.group?.role === 'member' ? c.group.people.find((x) => x.you)!.subtotal : c.total;

/** Which cart line the user means. Returns a question when it is genuinely unclear. */
function resolveLine(s: Session, cart: CartView, terms: string[]): Item | string {
  if (cart.group?.role === 'member') cart = { ...cart, items: cart.items.filter((i) => i.yours) };
  if (!cart.items.length) return "You haven't added anything to this group order yet.";
  if (terms.length) {
    const scored = cart.items.map((i) => ({ i, n: matches(i.name, terms) })).filter((x) => x.n > 0);
    const best = Math.max(0, ...scored.map((x) => x.n));
    const top = scored.filter((x) => x.n === best);
    if (top.length === 1) return top[0]!.i;
    return top.length
      ? `Which one do you mean: ${top.map((x) => x.i.name).join(' or ')}?`
      : `I don't see ${terms.join(' ')} in your cart. You have ${cart.items.map((i) => i.name).join(', ')}.`;
  }
  if (cart.items.length === 1) return cart.items[0]!;
  return (
    cart.items.find((i) => i.dish_id === s.state.focus) ??
    `Which item do you mean: ${cart.items.map((i) => i.name).join(' or ')}?`
  );
}

async function edit(s: Session, p: Parsed): Promise<string> {
  const c = await s.call<CartView>('view_cart');
  if (!c.ok) return c.error.message;
  if (!c.data.items.length) {
    if (p.action === 'set_quantity' && s.state.options.length === 1)
      return addAndPreview(s, s.state.options[0]!, p.quantity!, '');
    return 'Your cart is empty. What would you like to order?';
  }
  const hasKind =
    !p.category ||
    p.terms.length > 0 ||
    c.data.items.some((i) =>
      CATEGORY_TERMS[p.category!].some((t) => ` ${clean(i.name)}`.includes(` ${t}`)),
    );
  // Never fall back to another line: "remove the dessert" must not take out the main course.
  if (!hasKind)
    return `I don't see a ${p.category!} in your cart. You have ${c.data.items.map((i) => i.name).join(', ')}.`;
  const terms = p.terms.length
    ? p.terms
    : p.category
      ? c.data.items
          .filter((i) =>
            CATEGORY_TERMS[p.category!].some((t) => ` ${clean(i.name)}`.includes(` ${t}`)),
          )
          .map((i) => clean(i.name))
          .slice(0, 1)
      : [];
  const line = resolveLine(
    s,
    c.data,
    terms.flatMap((t) => t.split(' ')),
  );
  if (typeof line === 'string') return line;
  const quantity = p.action === 'remove' ? 0 : p.quantity!;
  const r = await s.call<CartView>('update_cart_item', { item_id: line.item_id, quantity });
  if (!r.ok)
    return `I kept ${line.quantity} x ${line.name}. ${r.error.message}${r.error.code === 'BUDGET_EXCEEDED' ? ' If you want to spend more, tell me the new limit.' : ''}`;
  if (quantity) s.state.focus = line.dish_id;
  if (!r.data.items.length)
    return `I've removed ${line.name}. Your cart is empty now. What would you like instead?`;
  return preview(s, quantity ? `${line.name} is now ${quantity}.` : `I've removed ${line.name}.`);
}

async function swap(s: Session, p: Parsed): Promise<string> {
  const c = await s.call<CartView>('view_cart');
  if (!c.ok) return c.error.message;
  if (!c.data.items.length) return find(s, { ...p, action: 'order' });
  const line = resolveLine(s, c.data, p.target);
  if (typeof line === 'string') return line;
  return replaceLine(s, c.data, line, p, `Swapped ${line.name} for`);
}

async function replaceLine(
  s: Session,
  cart: CartView,
  line: Item,
  p: Parsed,
  lead: string,
): Promise<string> {
  const base = filters(s);
  const menu = await suitable(s, cart.restaurant!.restaurant_id, base);
  let c = menu.filter((d) => d.dish_id !== line.dish_id && d.name !== line.name);
  const old = line.spice_level ?? 3;
  if (p.relative === 'less_spicy') c = c.filter((d) => (d.spice_level ?? 9) < old);
  else if (p.relative === 'more_spicy') c = c.filter((d) => (d.spice_level ?? 0) > old);
  else if (p.relative === 'cheaper') c = c.filter((d) => d.price < line.unit_price);
  else if (base.min_spice !== undefined && !p.terms.length)
    c = c.filter((d) => (d.spice_level ?? 0) >= (base.min_spice as number));
  if (p.terms.length)
    c = c.filter((d) => matches(`${d.name} ${d.category ?? ''}`, p.terms) === p.terms.length);
  else if (p.category) c = c.filter((d) => inCategory(d, p.category!));
  else {
    // Like for like: a curry is not replaced by a lassi.
    const was =
      menu.find((d) => d.dish_id === line.dish_id) ??
      ({ name: line.name, category: null, cuisine: null } as DishView);
    const kind = (['drink', 'dessert'] as const).find((k) => inCategory(was, k));
    c = c.filter((d) =>
      kind ? inCategory(d, kind) : !inCategory(d, 'drink') && !inCategory(d, 'dessert'),
    );
  }
  // Someone who already chose to go over their usual budget is not held to it for a swap.
  const limit =
    cart.limits.max_total ?? (cart.over_budget_by > 0 ? cart.total : cart.limits.budget);
  const room = limit - (spent(cart) - line.item_total);
  const affordable = c.filter(
    (d) =>
      d.price * line.quantity <= room &&
      (!cart.limits.max_eta_minutes || d.eta_minutes <= cart.limits.max_eta_minutes),
  );
  if (!affordable.length) {
    const kept = `${cart.restaurant!.name} has nothing ${p.terms.join(' ') || p.relative?.replace('_', ' ') || 'else'} that fits, so ${line.name} is still in your cart.`;
    if (cart.items.length > 1) return kept;
    // Only one line, so a different restaurant is a fair suggestion.
    const last = s.state.search;
    const like =
      p.terms.length || p.category
        ? p
        : { ...p, terms: last?.terms ?? [], category: last?.category ?? null };
    const { max_price: _m, ...taste } = base;
    return `${kept} ${await find(
      s,
      { ...like, quantity: line.quantity, action: 'order', from: null },
      {
        ...taste,
        ...(p.relative === 'cheaper' ? { max_price: line.unit_price - 1 } : {}),
        ...(p.relative === 'less_spicy' ? { max_spice: Math.max(0, old - 1) } : {}),
        ...(p.relative === 'more_spicy' ? { min_spice: Math.min(5, old + 1) } : {}),
      },
    )}`;
  }
  affordable.sort((a, b) => rank(p)({ d: a }, { d: b }));
  const next = affordable[0]!;
  const gone = await s.call('update_cart_item', { item_id: line.item_id, quantity: 0 });
  if (!gone.ok) return gone.error.message;
  const added = await s.call('add_to_cart', { dish_id: next.dish_id, quantity: line.quantity });
  if (!added.ok) {
    await s.call('add_to_cart', {
      dish_id: line.dish_id,
      quantity: line.quantity,
      ...(line.customization ? { customization: line.customization } : {}),
    });
    return `I couldn't make that swap, so ${line.name} is still in your cart. ${added.error.message}`;
  }
  s.state.focus = next.dish_id;
  return preview(s, `${lead} ${describe(toOption(next, cart.restaurant!.name))}.`);
}

/** "Actually, keep it under 250": limits are already recorded, so fix whatever they broke. */
async function refine(s: Session, p: Parsed): Promise<string> {
  const c = await s.call<CartView>('view_cart');
  if (!c.ok) return c.error.message;
  // With nothing in the cart, a new limit continues the last search.
  if (!c.data.items.length) return find(s, { ...p, ...s.state.search, action: 'order' });
  const silent = unreported(c.data.limits.allergens);
  if (silent.length)
    return `${unreportedText(silent)} That includes the ${c.data.items.map((i) => i.name).join(', ')} in your cart, so I won't order it.`;
  const taste =
    p.limits.minSpice !== undefined || p.limits.maxSpice !== undefined || p.relative !== null;
  const mine = c.data.items.filter((i) => i.yours);
  if (!mine.length) return preview(s, 'Noted for the dishes you add.');
  const line = resolveLine(s, c.data, []);
  const broken = mine.filter(
    (i) =>
      c.data.validation.issues.some((x) => x.dish_id === i.dish_id) || matches(i.name, p.avoid) > 0,
  );
  if (c.data.validation.ok && !taste && !broken.length) return preview(s, 'That already fits.');
  const target =
    broken[0] ??
    (typeof line === 'string' ? [...mine].sort((a, b) => b.item_total - a.item_total)[0]! : line);
  return replaceLine(s, c.data, target, p, `To fit that, I replaced ${target.name} with`);
}

async function usual(s: Session, p: Parsed): Promise<string> {
  const r = await s.call<{ orders: OrderView[] }>('list_orders', { limit: 20 });
  if (!r.ok) return r.error.message;
  let past = r.data.orders.filter((o) => o.status !== 'CANCELLED');
  if (p.from) past = past.filter((o) => matches(o.restaurant.name, clean(p.from!).split(' ')) > 0);
  if (!past.length)
    return `I don't have a past order${p.from ? ` from ${p.from}` : ''} to go on, so I won't guess. What would you like?`;
  const last = /\b(last|previous)\b/.test(norm(s.userText));
  const key = (o: OrderView) =>
    o.restaurant.restaurant_id +
    o.items
      .map((i) => `${i.dish_id}x${i.quantity}`)
      .sort()
      .join();
  const counts = new Map<string, number>();
  past.forEach((o) => counts.set(key(o), (counts.get(key(o)) ?? 0) + 1));
  const best = last
    ? past[0]!
    : [...past].sort((a, b) => counts.get(key(b))! - counts.get(key(a))!)[0]!;
  const times = counts.get(key(best))!;
  const skipped: string[] = [];
  for (const i of best.items) {
    const a = await s.call('add_to_cart', {
      dish_id: i.dish_id,
      quantity: i.quantity,
      ...(i.customization ? { customization: i.customization } : {}),
    });
    if (!a.ok) skipped.push(a.error.message);
  }
  if (skipped.length === best.items.length)
    return `I couldn't repeat that order. ${skipped.join(' ')}`;
  const lead = `Based on ${times > 1 ? `${times} past orders` : 'your past order'} from ${best.restaurant.name}: ${best.items.map((i) => `${i.quantity} x ${i.name}`).join(', ')}.`;
  return preview(
    s,
    `${lead}${skipped.length ? ` I left something out: ${skipped.join(' ')}` : ''}`,
  );
}

/** Answers a question about a dish from what the restaurant has recorded, and says what is not known. */
async function about(s: Session, p: Parsed): Promise<string> {
  const c = await s.call<CartView>('view_cart');
  if (!c.ok) return c.error.message;
  const facts = (diet: string, spice: number | null) =>
    `${({ veg: 'vegetarian', egg: 'made with egg', nonveg: 'non-vegetarian' } as Record<string, string>)[diet] ?? `of unknown diet type`}${spice === null ? '' : `, spice level ${spice} of 5`}`;
  if (s.state.stage === 'RECOMMENDING' && s.state.options.length) {
    const named = s.state.options.filter((o) => matches(o.name, p.terms) === p.terms.length);
    offer(s);
    return `${(named.length ? named : s.state.options).map((o) => `**${o.name}** is ${facts(o.diet, o.spice_level)}.`).join(' ')} Which one should I add?`;
  }
  if (!c.data.items.length) return 'Which dish do you mean?';
  const line = resolveLine(s, c.data, p.terms);
  if (typeof line === 'string') return line;
  const listed = line.allergens.map(allergenLabel).join(', ');
  return preview(
    s,
    `**${line.name}** is ${facts(line.diet, line.spice_level)}${line.jain_friendly ? ', Jain-friendly' : ''}. ${listed ? `Listed allergens: ${listed}.` : 'No allergens are listed.'} Restaurants don't always list ingredients, so I can't rule out anything else.`,
  );
}

async function latestOrder(s: Session): Promise<OrderView | string> {
  const r = await s.call<{ orders: OrderView[] }>('list_orders', { limit: 5 });
  if (!r.ok) return r.error.message;
  const mentioned = /\bTWG-[0-9A-F]{16}\b/i.exec(s.userText)?.[0].toUpperCase();
  return (
    r.data.orders.find((o) => (mentioned ? o.order_id === mentioned : true)) ??
    "I can't find an order to look at."
  );
}
async function track(s: Session): Promise<string> {
  if (
    !s.state.last_order_id &&
    /\b(go through|placed|confirmed|ordered|work)\b/.test(norm(s.userText))
  ) {
    const c = await s.call<CartView>('view_cart');
    if (c.ok && c.data.items.length) return preview(s, 'No, nothing has been ordered yet.');
  }
  const o = await latestOrder(s);
  if (typeof o === 'string') return o;
  const r = await s.call<OrderView>('track_order', { order_id: o.order_id });
  return r.ok ? orderText(r.data) : r.error.message;
}
const orderText = (o: OrderView) =>
  `Order ${o.order_id} from ${o.restaurant.name} is **${o.status.toLowerCase().replace(/_/g, ' ')}**.${o.estimated_delivery_at ? ` Estimated delivery is about ${o.eta_minutes} minutes from when it was placed.` : ''}${o.can_cancel ? ' You can still cancel it.' : ''}`;
async function cancel(s: Session): Promise<string> {
  const o = await latestOrder(s);
  if (typeof o === 'string' || !o.can_cancel) {
    const c = await s.call<CartView>('view_cart');
    if (c.ok && c.data.items.length)
      return 'Nothing in your cart has been ordered, so there is nothing to cancel. Say "clear the cart" to empty it.';
    if (typeof o === 'string') return o;
  }
  const r = await s.call<OrderView>('cancel_order', { order_id: o.order_id });
  return r.ok ? `Order ${o.order_id} from ${o.restaurant.name} is cancelled.` : r.error.message;
}

export function cartText(c: CartView): string {
  if (!c.items.length) return 'Your cart is empty. What would you like to eat?';
  const lines = c.items
    .map(
      (i) =>
        `- ${i.quantity} x ${i.name}${i.added_by ? ` for ${i.added_by}` : ''}: ${rs(i.item_total)}`,
    )
    .join('\n');
  const bad = c.validation.ok
    ? ''
    : `\n\nThis cart needs a change first: ${c.validation.issues.map((i) => i.message).join(' ')}`;
  const heading = c.group
    ? `Group order from **${c.restaurant!.name}**`
    : `From **${c.restaurant!.name}**`;
  return `${heading}\n${lines}\nSubtotal ${rs(c.subtotal)}, delivery ${rs(c.delivery_fee)}, service ${rs(c.service_fee)}\n**Total ${rs(c.total)}**, arriving in about ${c.eta_minutes} min at ${c.delivery_address.line}.${bad}`;
}
export function previewText(c: CartView): string {
  const a = c.limits.allergens;
  const over = c.requires_budget_confirmation
    ? `\n**This is ${rs(c.over_budget_by)} over your usual ${rs(c.limits.budget)} budget.**`
    : '';
  if (c.group)
    return `${cartText(c)}${over}\nEach dish was checked against the diet and allergies of the person it is for.`;
  return `${cartText(c)}${over}\nChecked for your ${c.limits.diet} diet${a.length ? ` and allergies (${a.join(', ').replace(/_/g, ' ')})` : ''}.`;
}

async function preview(s: Session, lead: string, after = ''): Promise<string> {
  const hostReviews = (c: CartView) =>
    [lead, cartText(c), `${c.group?.host ?? 'The host'} will review and place this group order.`]
      .filter(Boolean)
      .join('\n\n');
  if (s.cart?.group?.role === 'member') return hostReviews(s.cart);
  const r = await s.call<{ preview: CartView }>('preview_order');
  if (!r.ok && r.error.code === 'GROUP_HOST_ONLY') {
    const c = await s.call<CartView>('view_cart');
    if (c.ok) return hostReviews(c.data);
  }
  if (!r.ok) return [lead, r.error.message].filter(Boolean).join(' ');
  s.previewText = previewText(r.data.preview);
  const ask = r.data.preview.requires_budget_confirmation
    ? 'Shall I go over your usual budget and place this order?'
    : 'Shall I place this order?';
  return [lead, s.previewText, after, ask].filter(Boolean).join('\n\n');
}
