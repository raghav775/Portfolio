import type { CartView } from '../services/cart.js';
import type { OrderView } from '../services/orders.js';
import { clean } from '../domain/allergens.js';
import { isConfirmation, type Parsed, norm } from './nlu.js';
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
  const text = ` ${clean(`${d.category ?? ''} ${d.name}`)} `;
  return CATEGORY_TERMS[c].some((t) => text.includes(` ${t}`));
};
const matches = (text: string, terms: string[]) => {
  const t = ` ${clean(text)} `;
  return terms.filter((w) => t.includes(` ${w.length > 3 ? w.replace(/(es|s)$/, '') : w}`)).length;
};
const describe = (o: Option) =>
  `**${o.name}** from ${o.restaurant}: ${rs(o.price)}, about ${o.eta_minutes} min${o.rating ? `, rated ${o.rating}` : ''}`;

export async function runRules(s: Session, p: Parsed): Promise<string> {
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
  if (isConfirmation(s.userText)) {
    const c = await s.call<CartView>('view_cart');
    if (c.ok && c.data.items.length)
      return preview(s, 'Here is the order as it stands, so you can check it first.');
    return 'There is nothing waiting for a yes. What would you like to eat?';
  }

  switch (p.action) {
    case 'greet':
    case 'help':
      return 'Hi, I\'m Genie. Tell me what you feel like eating, with any budget, time limit or allergies, for example "something spicy under ₹300 in 30 minutes, no peanuts". I will show you the full order before anything is placed.';
    case 'view_cart': {
      const c = await s.call<CartView>('view_cart');
      return c.ok ? cartText(c.data) : c.error.message;
    }
    case 'clear': {
      const c = await s.call('clear_cart');
      return c.ok ? 'Your cart is empty now. What would you like instead?' : c.error.message;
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
  if (!opts.length || s.state.stage !== 'RECOMMENDING' || p.action === 'recommend') return null;
  const t = norm(s.userText);
  const exact = opts.filter((o) => t.includes(norm(o.name)));
  if (exact.length) return exact.sort((a, b) => b.name.length - a.name.length)[0]!;
  const ord =
    /\b(?:(first|1st|top)|(second|2nd)|(third|3rd)|(fourth|4th)|(fifth|5th))\b/.exec(t) ??
    /\b(?:option|number|no\.?|#) ?(?:(1)|(2)|(3)|(4)|(5))\b/.exec(t);
  if (ord) return opts[ord.slice(1).findIndex(Boolean)] ?? null;
  if (!p.terms.length || Object.keys(p.limits).length) return null;
  const hits = opts.filter((o) => matches(`${o.name} ${o.restaurant}`, p.terms) === p.terms.length);
  return hits.length === 1 ? hits[0]! : null;
}

async function find(s: Session, p: Parsed): Promise<string> {
  const st = s.state;
  const cartNow = await s.call<CartView>('view_cart');
  const cart = cartNow.ok && cartNow.data.items.length ? cartNow.data : null;
  // Once a cart exists, more food has to come from the same kitchen.
  if (cart?.restaurant && (p.action === 'add' || p.category) && !p.from)
    return addFromCurrent(s, p, cart);

  const base = filters(s);
  const query = [...p.terms, ...(p.from ? [p.from] : [])].join(' ');
  // With a quantity, one dish must leave room for the others.
  const max = base.max_price as number | undefined;
  const args = {
    ...base,
    ...(max && p.quantity ? { max_price: Math.floor(max / p.quantity) } : {}),
    ...(p.sort ? { sort: p.sort } : {}),
    limit: p.category ? 50 : 10,
    ...(query ? { query } : {}),
  };
  let r = await s.call<SearchResult>('search_restaurants', args);
  if (!r.ok) return r.error.message;
  // Nothing specific asked for: look through saved favourite cuisines before the general list.
  if (!query && !p.sort && !p.category) {
    for (const cuisine of s.tastes.cuisines.slice(0, 2)) {
      const liked = await s.call<SearchResult>('search_restaurants', { ...args, cuisine });
      if (liked.ok && liked.data.total_dishes) {
        r = liked;
        break;
      }
    }
  }
  let found = r.data.restaurants.flatMap((x) =>
    x.matching_dishes.map((d) => ({ d, o: toOption(d, x.name) })),
  );
  if (p.category) found = found.filter((f) => inCategory(f.d, p.category!));
  if (!found.length) return nothingFound(s, p, base, query);

  const wantsOrder = p.action === 'order' || p.action === 'add';
  const full = found.filter(
    (f) =>
      matches(
        `${f.d.name} ${f.d.cuisine ?? ''} ${f.d.category ?? ''} ${f.d.ingredients.join(' ')} ${f.o.restaurant}`,
        p.terms,
      ) === p.terms.length,
  );
  const exact = !p.terms.length || full.length > 0;
  const list = (full.length ? full : found).sort(byTaste(s, p)).map((f) => f.o);
  st.options = list.slice(0, 5);
  st.wanted = p.quantity;

  const vague =
    !p.terms.length && !p.category && !p.from && !p.sort && !Object.keys(st.limits).length;
  if (wantsOrder && vague) {
    s.setStage('RECOMMENDING');
    s.emit({ type: 'options', options: st.options });
    return `What are you in the mood for? A few well-rated picks:\n${listText(st.options)}`;
  }
  if (wantsOrder && exact) {
    if (cart) {
      const cleared = cart.restaurant?.restaurant_id === list[0]!.restaurant_id;
      if (!cleared) {
        s.setStage('RECOMMENDING');
        s.emit({ type: 'options', options: st.options });
        return `Your cart has food from ${cart.restaurant!.name}, and one order can only come from one restaurant. Say "clear the cart" to switch, or pick something else from ${cart.restaurant!.name}.`;
      }
    }
    const others = list.slice(1, 3);
    return addAndPreview(
      s,
      list[0]!,
      p.quantity ?? 1,
      others.length
        ? `Other options: ${others.map((o) => `${o.name} (${o.restaurant}, ${rs(o.price)})`).join('; ')}.`
        : '',
    );
  }
  s.setStage('RECOMMENDING');
  s.emit({ type: 'options', options: st.options });
  const lead = exact
    ? 'These fit what you asked for:'
    : `I couldn't find an exact match for "${p.terms.join(' ')}", but these are close:`;
  return `${lead}\n${listText(st.options)}\nWhich one should I add?`;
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

/** Explains which limit is in the way by relaxing one at a time. Diet and allergies are never relaxed. */
async function nothingFound(
  s: Session,
  p: Parsed,
  base: Record<string, unknown>,
  query: string,
): Promise<string> {
  const what = query ? `"${query}"` : p.category ? `a ${p.category}` : 'anything';
  const relax: [string[], string][] = [
    [['max_eta_minutes'], `within ${base.max_eta_minutes as number} minutes`],
    [['min_spice', 'max_spice'], 'at that spice level'],
    [['min_rating'], 'with that rating'],
  ];
  for (const [keys, label] of relax) {
    if (!keys.some((k) => k in base)) continue;
    const args = Object.fromEntries(Object.entries(base).filter(([k]) => !keys.includes(k)));
    const r = await s.call<SearchResult>('search_restaurants', {
      ...args,
      limit: 3,
      ...(query ? { query } : {}),
    });
    if (r.ok && r.data.total_dishes > 0) {
      s.emit({ type: 'options', options: s.state.options.slice(0, 3) });
      return `I couldn't find ${what} ${label} that also fits your other limits. Without that limit there is:\n${listText(s.state.options.slice(0, 3))}\nShall I go with one of these?`;
    }
  }
  s.state.options = [];
  const limits = [
    s.state.limits.max_total
      ? `a total of ${rs(s.state.limits.max_total)} including fees`
      : 'your budget',
    'your diet and allergies',
  ].join(' and ');
  return `I couldn't find ${what} that fits ${limits}. I won't relax your diet or allergies, but you can try another dish or raise the budget.`;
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
    return `I couldn't add ${o.name}: ${r.error.message}`;
  }
  s.state.focus = o.dish_id;
  s.state.wanted = null;
  return preview(s, `I've added ${quantity > 1 ? `${quantity} x ` : ''}${describe(o)}.`, after);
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
  if (!c.length) {
    return `${name} has no ${p.terms.join(' ') || p.category || 'other dish'} that fits your order. Everything in one order has to come from the same restaurant.`;
  }
  c.sort((a, b) => rank(p)({ d: a }, { d: b }));
  const room = cart.limits.budget - cart.total;
  const qty = p.quantity ?? 1;
  const pick = c.find((d) => d.price * qty <= room);
  if (!pick)
    return `The ${c[0]!.name} at ${rs(c[0]!.price)} would take you over your ${rs(cart.limits.budget)} limit; you have ${rs(Math.max(0, room))} left.`;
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
  return r.ok ? r.data.items : [];
}

/** Which cart line the user means. Returns a question when it is genuinely unclear. */
function resolveLine(s: Session, cart: CartView, terms: string[]): Item | string {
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
  let c = (await suitable(s, cart.restaurant!.restaurant_id, base)).filter(
    (d) => d.dish_id !== line.dish_id,
  );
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
    const was = { name: line.name, category: null } as DishView;
    const kind = (['drink', 'dessert'] as const).find((k) => inCategory(was, k));
    c = c.filter((d) =>
      kind ? inCategory(d, kind) : !inCategory(d, 'drink') && !inCategory(d, 'dessert'),
    );
  }
  const room = cart.limits.budget - (cart.total - line.item_total);
  const affordable = c.filter(
    (d) =>
      d.price * line.quantity <= room &&
      (!cart.limits.max_eta_minutes || d.eta_minutes <= cart.limits.max_eta_minutes),
  );
  if (!affordable.length)
    return `${cart.restaurant!.name} has nothing else that fits, so I left ${line.name} in your cart.`;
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
  if (!c.data.items.length) return find(s, { ...p, action: 'order' });
  const taste =
    p.limits.minSpice !== undefined || p.limits.maxSpice !== undefined || p.relative !== null;
  const line = resolveLine(s, c.data, []);
  if (c.data.validation.ok && !taste) return preview(s, 'That already fits.');
  const broken = c.data.items.filter((i) =>
    c.data.validation.issues.some((x) => x.dish_id === i.dish_id),
  );
  const target =
    broken[0] ??
    (typeof line === 'string'
      ? [...c.data.items].sort((a, b) => b.item_total - a.item_total)[0]!
      : line);
  const taken = await replaceLine(
    s,
    c.data,
    target,
    p,
    `To fit that, I replaced ${target.name} with`,
  );
  if (s.preview) return taken;
  if (c.data.items.length > 1) return taken;
  // Nothing suitable in this kitchen: look elsewhere, but let the user choose before the cart is replaced.
  const r = await s.call<SearchResult>('search_restaurants', { ...filters(s), limit: 5 });
  if (!r.ok || !s.state.options.length)
    return `${c.data.validation.issues.map((i) => i.message).join(' ')} I couldn't find an alternative that fits, so I left the cart as it was.`;
  s.emit({ type: 'options', options: s.state.options });
  return `${target.name} no longer fits, and ${c.data.restaurant!.name} has no alternative. Elsewhere there is:\n${listText(s.state.options)}\nSay "clear the cart" and then pick one to switch.`;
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
  const o = await latestOrder(s);
  if (typeof o === 'string') return o;
  const r = await s.call<OrderView>('track_order', { order_id: o.order_id });
  return r.ok ? orderText(r.data) : r.error.message;
}
const orderText = (o: OrderView) =>
  `Order ${o.order_id} from ${o.restaurant.name} is **${o.status.toLowerCase().replace(/_/g, ' ')}**.${o.estimated_delivery_at ? ` Estimated delivery is about ${o.eta_minutes} minutes from when it was placed.` : ''}${o.can_cancel ? ' You can still cancel it.' : ''}`;
async function cancel(s: Session): Promise<string> {
  const o = await latestOrder(s);
  if (typeof o === 'string') return o;
  const r = await s.call<OrderView>('cancel_order', { order_id: o.order_id });
  return r.ok ? `Order ${o.order_id} from ${o.restaurant.name} is cancelled.` : r.error.message;
}

export function cartText(c: CartView): string {
  if (!c.items.length) return 'Your cart is empty. What would you like to eat?';
  const lines = c.items.map((i) => `- ${i.quantity} x ${i.name}: ${rs(i.item_total)}`).join('\n');
  const bad = c.validation.ok
    ? ''
    : `\n\nThis cart needs a change first: ${c.validation.issues.map((i) => i.message).join(' ')}`;
  return `From **${c.restaurant!.name}**\n${lines}\nSubtotal ${rs(c.subtotal)}, delivery ${rs(c.delivery_fee)}, service ${rs(c.service_fee)}\n**Total ${rs(c.total)}**, arriving in about ${c.eta_minutes} min at ${c.delivery_address.line}.${bad}`;
}
export function previewText(c: CartView): string {
  const a = c.limits.allergens;
  return `${cartText(c)}\nChecked for your ${c.limits.diet} diet${a.length ? ` and allergies (${a.join(', ').replace(/_/g, ' ')})` : ''}.`;
}

async function preview(s: Session, lead: string, after = ''): Promise<string> {
  const r = await s.call<{ preview: CartView }>('preview_order');
  if (!r.ok) return [lead, r.error.message].filter(Boolean).join(' ');
  s.previewText = previewText(r.data.preview);
  return [lead, s.previewText, after, 'Shall I place this order?'].filter(Boolean).join('\n\n');
}
