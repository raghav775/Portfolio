export interface Issue {
  code: string;
  message: string;
}
export interface CartItem {
  item_id: string;
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  item_total: number;
  customization: string | null;
  diet: string;
  added_by: string | null;
  yours: boolean;
}
export interface Group {
  role: 'host' | 'member';
  host: string;
  invite_code: string | null;
  people: { name: string; you: boolean; subtotal: number }[];
}
export interface Cart {
  group: Group | null;
  restaurant: { restaurant_id: string; name: string } | null;
  items: CartItem[];
  subtotal: number;
  delivery_fee: number;
  service_fee: number;
  total: number;
  eta_minutes: number | null;
  delivery_address: { label: string; line: string; city: string };
  limits: {
    diet: string;
    allergens: string[];
    budget: number;
    max_total: number | null;
    max_eta_minutes: number | null;
  };
  over_budget_by: number;
  validation: { ok: boolean; issues: Issue[] };
  requires_high_value_confirmation: boolean;
}
export interface Dish {
  dish_id: string;
  name: string;
  price: number;
  category: string | null;
  diet: string;
  jain_friendly: boolean;
  spice_level: number | null;
  allergens: string[];
  ingredients: string[];
  eta_minutes: number;
  rating: number | null;
  is_available: boolean;
  suitable_for_you: boolean;
  not_suitable_because: string[];
}
export interface Restaurant {
  restaurant_id: string;
  name: string;
  area: string | null;
  cuisines: string[];
  rating: number | null;
  is_open: boolean;
  distance_km: number;
  delivery_fee: number;
  matching_dishes: Dish[];
}
export interface Order {
  order_id: string;
  status: string;
  restaurant: { name: string };
  items: { dish_id: string; name: string; quantity: number; item_total: number }[];
  subtotal: number;
  delivery_fee: number;
  service_fee: number;
  total: number;
  placed_at: string;
  eta_minutes: number;
  estimated_delivery_at: string | null;
  delivery_address: { line: string; city: string };
  status_history: { status: string; at: string }[];
  can_cancel: boolean;
  simulation_speed: number;
}
export interface Profile {
  name: string;
  email: string;
  city: string;
  diet: string;
  allergens: string[];
  budget: number;
  cuisines: string[];
  spice_level: number | null;
  remember_orders: boolean;
  address: { line: string } | null;
}
export interface Option {
  dish_id: string;
  name: string;
  restaurant: string;
  price: number;
  eta_minutes: number;
  spice_level: number | null;
  rating: number | null;
  diet: string;
}
export interface Tool {
  id?: number;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'ok' | 'error';
  summary?: string;
  ms?: number;
}
export interface Meta {
  engine?: string;
  tools?: {
    name: string;
    args: Record<string, unknown>;
    ok: boolean;
    error?: string;
    ms: number;
  }[];
  preview?: { preview: Cart; expires_at: string } | null;
  preview_text?: string | null;
  order?: Order | null;
  options?: Option[] | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const HEADERS = { 'x-twiggy-client': 'web' };

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...HEADERS,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(
      0,
      'OFFLINE',
      'Twiggy could not be reached. Check your connection and try again.',
    );
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok)
    throw new ApiError(
      res.status,
      data?.error?.code ?? 'ERROR',
      data?.error?.message ?? 'Something went wrong. Please try again.',
    );
  return data as T;
}

/** Sends a chat message and hands over each server-sent event as it arrives. */
export async function streamTurn(
  id: string,
  text: string,
  on: (event: string, data: never) => void,
): Promise<void> {
  const res = await fetch(`/api/genie/conversations/${id}/messages`, {
    method: 'POST',
    headers: { ...HEADERS, accept: 'text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => null);
    throw new ApiError(
      res.status,
      data?.error?.code ?? 'ERROR',
      data?.error?.message ?? 'Genie could not answer. Please try again.',
    );
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let finished = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    for (let i = buffer.indexOf('\n\n'); i >= 0; i = buffer.indexOf('\n\n')) {
      const frame = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      const event = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (!event || !data) continue;
      const parsed = JSON.parse(data);
      if (event === 'error') throw new ApiError(500, parsed.code, parsed.message);
      if (event === 'done') finished = true;
      on(event, parsed as never);
    }
  }
  if (!finished)
    throw new ApiError(
      0,
      'INTERRUPTED',
      'The connection dropped before Genie finished. Check your cart before trying again.',
    );
}

export const rs = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
