import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Diet } from '../domain/diet.js';
import type { CartView } from '../services/cart.js';
import type { OrderView } from '../services/orders.js';
import type { search } from '../services/catalog.js';
import { isConfirmation, mentionsCancel, mentionsLeaving, type Parsed } from './nlu.js';

export type Stage =
  | 'IDLE'
  | 'RECOMMENDING'
  | 'MODIFYING_CART'
  | 'AWAITING_CONFIRMATION'
  | 'AWAITING_HIGH_VALUE_CONFIRMATION'
  | 'ORDER_PLACED';
export type SearchResult = Awaited<ReturnType<typeof search>>;
export type DishView = SearchResult['restaurants'][number]['matching_dishes'][number];
export interface Option {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant: string;
  price: number;
  eta_minutes: number;
  spice_level: number | null;
  rating: number | null;
  diet: string;
}

/** Structured memory of a conversation, stored server-side and never editable by a model. */
export interface GenieState {
  stage: Stage;
  limits: {
    max_total?: number | null;
    max_eta_minutes?: number | null;
    diet?: Diet | null;
    allergens?: string[];
    min_spice?: number | null;
    max_spice?: number | null;
    min_rating?: number | null;
    nonveg_only?: boolean;
    /** Unwanted foods that only a dish's name can be checked for. */
    avoid?: string[];
  };
  pending: {
    confirmation_id: string;
    expires_at: string;
    total: number;
    high_value: boolean;
    /** The preview said it was over the usual budget, so a yes to it covers that too. */
    over_budget: boolean;
  } | null;
  /** The last thing looked for, so "raise it to 400" continues the same request. */
  search: Pick<Parsed, 'terms' | 'category' | 'from' | 'quantity' | 'light'> | null;
  options: Option[];
  /** Quantity asked for before a dish was chosen. */
  wanted: number | null;
  focus: string | null;
  last_order_id: string | null;
  asked: 'address' | 'cancel' | null;
  /** A dish from another restaurant that was proposed in place of the current cart. */
  switch_to: { option: Option; quantity: number } | null;
}
export const newState = (): GenieState => ({
  stage: 'IDLE',
  limits: {},
  pending: null,
  search: null,
  options: [],
  wanted: null,
  focus: null,
  last_order_id: null,
  asked: null,
  switch_to: null,
});

export type GenieEvent =
  | { type: 'text'; delta: string }
  | {
      type: 'tool';
      id: number;
      name: string;
      args: Record<string, unknown>;
      status: 'running' | 'ok' | 'error';
      summary?: string;
      ms?: number;
    }
  | { type: 'options'; options: Option[] }
  | { type: 'cart'; cart: CartView }
  | { type: 'preview'; preview: CartView; expires_at: string }
  | { type: 'order'; order: OrderView }
  | { type: 'stage'; stage: Stage };

export interface ToolTrace {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  error?: string;
  ms: number;
}
export interface ToolError {
  code: string;
  message: string;
}
export type ToolResult<T = Record<string, unknown>> =
  { ok: true; data: T } | { ok: false; error: ToolError };

const GROUP_TOOLS = ['start_group_order', 'join_group_order', 'leave_group_order'];
const CART_TOOLS = new Set([
  ...GROUP_TOOLS,
  'add_to_cart',
  'update_cart_item',
  'clear_cart',
  'set_order_limits',
  'set_delivery_address',
  'view_cart',
]);
const CHANGES_CART = new Set([
  ...GROUP_TOOLS,
  'add_to_cart',
  'update_cart_item',
  'clear_cart',
  'set_order_limits',
  'set_delivery_address',
]);

/**
 * One user turn. Every tool call from either engine goes through `call`, which talks to the
 * real MCP endpoint and applies the rules a model must not be trusted with:
 *  - place_order needs a preview from an earlier turn plus a user message that is pure agreement;
 *  - a total above INR 2,000 needs a second agreement, given after the amount was shown;
 *  - the confirmation id is held here and never shown to a model;
 *  - cancel_order needs the user to have asked for it;
 *  - limits stated in the chat can be added to, but a model cannot drop an allergy.
 */
export class Session {
  readonly trace: ToolTrace[] = [];
  placed: OrderView | null = null;
  preview: { preview: CartView; expires_at: string } | null = null;
  cart: CartView | null = null;
  /** The part of the reply that repeats the preview, so the web app can show a card instead. */
  previewText: string | null = null;
  /** Saved tastes. They order suggestions; they never filter, unlike diet and allergies. */
  /** Things the reply must mention, such as a spelling that was corrected. */
  readonly notes = new Set<string>();
  tastes: {
    cuisines: string[];
    spice_level: number | null;
    remember_orders: boolean;
    budget: number;
  } = { cuisines: [], spice_level: null, remember_orders: true, budget: 500 };
  private seq = 0;
  /** Captured before anything runs, so a preview made in this turn can never be placed in it. */
  private readonly pendingAtStart: GenieState['pending'];
  private readonly stageAtStart: Stage;

  private constructor(
    private readonly client: Client,
    readonly state: GenieState,
    readonly userText: string,
    readonly emit: (e: GenieEvent) => void,
    private readonly maxCalls: number,
    private readonly signal: AbortSignal,
  ) {
    this.pendingAtStart = state.pending;
    this.stageAtStart = state.stage;
  }

  static async open(o: {
    mcpUrl: string;
    token: string;
    state: GenieState;
    userText: string;
    emit: (e: GenieEvent) => void;
    maxCalls: number;
    signal: AbortSignal;
  }) {
    const client = new Client({ name: 'genie', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(o.mcpUrl), {
        requestInit: { headers: { authorization: `Bearer ${o.token}` } },
      }) as Parameters<Client['connect']>[0],
    );
    return new Session(client, o.state, o.userText, o.emit, o.maxCalls, o.signal);
  }
  close = () => this.client.close();
  listTools = async () => (await this.client.listTools()).tools;
  get changedCart() {
    return this.trace.some(
      (t) =>
        t.ok && (CHANGES_CART.has(t.name) || t.name === 'place_order' || t.name === 'cancel_order'),
    );
  }

  private gate(
    name: string,
    args: Record<string, unknown>,
  ): { args: Record<string, unknown> } | { error: ToolError } {
    const deny = (code: string, message: string) => ({ error: { code, message } });
    if (this.trace.length >= this.maxCalls)
      return deny(
        'TOOL_BUDGET_EXHAUSTED',
        'Tool limit for this turn reached. Answer with what you have.',
      );
    if (name === 'place_order') {
      const p = this.pendingAtStart;
      if (!p || this.state.pending !== p)
        return deny(
          'NEEDS_PREVIEW',
          'There is no preview the user has already seen. Call preview_order, show it, and wait for their reply.',
        );
      if (!isConfirmation(this.userText, p.total))
        return deny(
          'NEEDS_USER_CONFIRMATION',
          "The user's latest message is not an explicit confirmation. Ask them to confirm the preview.",
        );
      if (p.high_value && this.stageAtStart !== 'AWAITING_HIGH_VALUE_CONFIRMATION') {
        this.setStage('AWAITING_HIGH_VALUE_CONFIRMATION');
        return deny(
          'NEEDS_HIGH_VALUE_CONFIRMATION',
          `The total is ₹${p.total.toLocaleString('en-IN')}, above ₹2,000. Tell the user the amount and ask them to confirm once more.`,
        );
      }
      return {
        args: {
          confirmation_id: p.confirmation_id,
          ...(p.over_budget ? { confirm_over_budget: true } : {}),
          ...(p.high_value ? { confirm_high_value: true } : {}),
        },
      };
    }
    if (
      name === 'cancel_order' &&
      !mentionsCancel(this.userText) &&
      !(this.state.asked === 'cancel' && isConfirmation(this.userText))
    ) {
      return deny('NEEDS_USER_REQUEST', 'The user did not ask to cancel an order. Ask them first.');
    }
    // Closing a group throws away other people's choices, so it has to be the user's idea.
    if (name === 'leave_group_order' && !mentionsLeaving(this.userText))
      return deny('NEEDS_USER_REQUEST', 'The user did not ask to leave or close the group order.');
    if (name === 'set_order_limits' && Array.isArray(args.allergens)) {
      return {
        args: {
          ...args,
          allergens: [
            ...new Set([...(this.state.limits.allergens ?? []), ...(args.allergens as string[])]),
          ],
        },
      };
    }
    return { args };
  }

  async call<T = Record<string, unknown>>(
    name: string,
    rawArgs: Record<string, unknown> = {},
  ): Promise<ToolResult<T>> {
    const id = ++this.seq;
    const started = performance.now();
    const gated = this.gate(name, rawArgs);
    const shown = name === 'place_order' ? { confirmation_id: '••••' } : rawArgs;
    this.emit({ type: 'tool', id, name, args: shown, status: 'running' });
    let result: ToolResult<T>;
    if ('error' in gated) result = { ok: false, error: gated.error };
    else {
      try {
        const r = await this.client.callTool({ name, arguments: gated.args }, undefined, {
          signal: this.signal,
          timeout: 20_000,
        });
        if (r.isError) {
          const text = (r.content as { text?: string }[])[0]?.text ?? '';
          let error: ToolError = { code: 'INVALID_INPUT', message: text.slice(0, 500) };
          if (text.startsWith('{"error"')) error = (JSON.parse(text) as { error: ToolError }).error;
          result = { ok: false, error };
        } else result = { ok: true, data: r.structuredContent as T };
      } catch (e) {
        if (this.signal.aborted) throw e;
        result = {
          ok: false,
          error: {
            code: 'TOOL_UNAVAILABLE',
            message:
              'That step did not respond. Nothing was changed by it as far as Genie knows; check the cart before retrying.',
          },
        };
      }
    }
    const ms = Math.round(performance.now() - started);
    this.trace.push({
      name,
      args: shown,
      ok: result.ok,
      ms,
      ...(result.ok ? {} : { error: result.error.code }),
    });
    this.emit({
      type: 'tool',
      id,
      name,
      args: shown,
      status: result.ok ? 'ok' : 'error',
      ms,
      summary: summarise(name, result),
    });
    this.observe(name, result as ToolResult<never>);
    return result;
  }

  /** Keeps the structured state in step with what the tools actually returned. */
  private observe(name: string, r: ToolResult<never>) {
    if (!r.ok) {
      if (name === 'place_order' && /^(CONFIRMATION|CART)_/.test(r.error.code)) {
        this.state.pending = null;
        this.setStage('MODIFYING_CART');
      }
      return;
    }
    const data = r.data as unknown;
    if (CART_TOOLS.has(name)) {
      this.cart = data as CartView;
      this.emit({ type: 'cart', cart: this.cart });
      if (CHANGES_CART.has(name)) {
        this.state.pending = null;
        this.preview = null;
        if (name === 'clear_cart') Object.assign(this.state, { focus: null, limits: {} });
        this.setStage(this.cart.items.length ? 'MODIFYING_CART' : 'IDLE');
      }
    } else if (name === 'search_restaurants') {
      this.state.options = (data as SearchResult).restaurants
        .flatMap((x) => x.matching_dishes.map((d) => toOption(d, x.name)))
        .slice(0, 10);
      if (this.state.stage === 'IDLE' || this.state.stage === 'ORDER_PLACED')
        this.setStage('RECOMMENDING');
    } else if (name === 'preview_order') {
      const p = data as {
        confirmation_id: string;
        expires_at: string;
        preview: CartView;
        requires_budget_confirmation: boolean;
        requires_high_value_confirmation: boolean;
      };
      this.state.pending = {
        confirmation_id: p.confirmation_id,
        expires_at: p.expires_at,
        total: p.preview.total,
        high_value: p.requires_high_value_confirmation,
        over_budget: p.requires_budget_confirmation,
      };
      this.preview = { preview: p.preview, expires_at: p.expires_at };
      this.cart = p.preview;
      this.emit({ type: 'cart', cart: p.preview });
      this.emit({ type: 'preview', ...this.preview });
      this.setStage('AWAITING_CONFIRMATION');
    } else if (name === 'place_order') {
      this.placed = data as OrderView;
      Object.assign(this.state, {
        pending: null,
        limits: {},
        search: null,
        options: [],
        focus: null,
        wanted: null,
        last_order_id: this.placed.order_id,
      });
      this.emit({ type: 'order', order: this.placed });
      this.setStage('ORDER_PLACED');
    } else if (name === 'track_order' || name === 'cancel_order') {
      this.emit({ type: 'order', order: data as OrderView });
    }
  }
  setStage(stage: Stage) {
    this.state.stage = stage;
    this.emit({ type: 'stage', stage });
  }
}

export const toOption = (d: DishView, restaurant: string): Option => ({
  dish_id: d.dish_id,
  name: d.name,
  restaurant_id: d.restaurant_id,
  restaurant,
  price: d.price,
  eta_minutes: d.eta_minutes,
  spice_level: d.spice_level,
  rating: d.rating,
  diet: d.diet,
});

function summarise(name: string, r: ToolResult<unknown>): string {
  if (!r.ok) return r.error.message.slice(0, 200);
  const d = r.data as Record<string, unknown>;
  if (name === 'search_restaurants') return `${d.total_dishes as number} suitable dishes`;
  if (name === 'get_menu') return `${d.total_items as number} dishes`;
  if (name === 'list_orders') return `${(d.orders as unknown[]).length} orders`;
  if (name === 'preview_order') return `Total ₹${(d.preview as CartView).total}`;
  if ('items' in d && 'total' in d)
    return `${(d.items as unknown[]).length} item(s), ₹${d.total as number}`;
  return 'Done';
}
