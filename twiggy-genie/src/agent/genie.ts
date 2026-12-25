import type pg from 'pg';
import type { Config } from '../config.js';
import { stricterDiet } from '../domain/diet.js';
import { AppError, notFound } from '../errors.js';
import type { Log } from '../mcp/server.js';
import { mealTime } from '../domain/mealtime.js';
import { cartOwner } from '../services/groups.js';
import { getProfile } from '../services/auth.js';
import { runLlm } from './llm.js';
import { extractLimits, isConfirmation, isDecline, parse, type Parsed } from './nlu.js';
import { AnthropicProvider } from './providers/anthropic.js';
import type { LlmProvider, Usage } from './providers/types.js';
import { cartText, runRules } from './rules.js';
import { type GenieEvent, type GenieState, newState, Session } from './session.js';

export function createProvider(c: Config): LlmProvider | null {
  if (c.GENIE_PROVIDER === 'rules' || (c.GENIE_PROVIDER === 'auto' && !c.ANTHROPIC_API_KEY))
    return null;
  return new AnthropicProvider(c.GENIE_MODEL, c.GENIE_EFFORT, {
    apiKey: c.ANTHROPIC_API_KEY,
    timeout: c.GENIE_TIMEOUT_MS,
  });
}

export interface TurnResult {
  reply: string;
  engine: string;
  meta: Record<string, unknown>;
}

export class Genie {
  constructor(
    private readonly pool: pg.Pool,
    private readonly config: Config,
    private readonly provider: LlmProvider | null,
    private readonly mcpUrl: () => string,
    private readonly log: Log,
  ) {}
  get engine() {
    return this.provider ? `${this.provider.name}:${this.provider.model}` : 'rules';
  }

  async create(userId: string): Promise<{ id: string }> {
    const { rows } = await this.pool.query(
      'INSERT INTO conversations (user_id,state) VALUES ($1,$2) RETURNING id',
      [userId, JSON.stringify(newState())],
    );
    return { id: rows[0].id };
  }
  async list(userId: string) {
    return (
      await this.pool.query(
        'SELECT id,title,updated_at FROM conversations WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 30',
        [userId],
      )
    ).rows;
  }
  async messages(userId: string, id: string) {
    const c = await this.pool.query('SELECT state FROM conversations WHERE id=$1 AND user_id=$2', [
      id,
      userId,
    ]);
    if (!c.rows[0]) throw notFound('That conversation');
    const { rows } = await this.pool.query(
      'SELECT role,content,meta,created_at FROM conversation_messages WHERE conversation_id=$1 ORDER BY id',
      [id],
    );
    return { stage: (c.rows[0].state as GenieState).stage, messages: rows };
  }

  async turn(o: {
    userId: string;
    token: string;
    conversationId: string;
    text: string;
    emit: (e: GenieEvent) => void;
    signal: AbortSignal;
  }): Promise<TurnResult> {
    const { rows } = await this.pool.query(
      `UPDATE conversations SET busy_until = now() + interval '3 minutes' WHERE id=$1 AND user_id=$2 AND (busy_until IS NULL OR busy_until < now()) RETURNING state`,
      [o.conversationId, o.userId],
    );
    if (!rows[0]) {
      await this.messages(o.userId, o.conversationId); // throws NOT_FOUND when it is not theirs
      throw new AppError('CONVERSATION_BUSY', 'Genie is still working on your last message.', 409);
    }
    try {
      return await this.run(o, { ...newState(), ...(rows[0].state as GenieState) });
    } finally {
      await this.pool.query('UPDATE conversations SET busy_until=NULL WHERE id=$1', [
        o.conversationId,
      ]);
    }
  }

  private async run(
    o: {
      userId: string;
      token: string;
      conversationId: string;
      text: string;
      emit: (e: GenieEvent) => void;
      signal: AbortSignal;
    },
    state: GenieState,
  ): Promise<TurnResult> {
    const history = (
      await this.pool.query(
        'SELECT role,content FROM (SELECT * FROM conversation_messages WHERE conversation_id=$1 ORDER BY id DESC LIMIT 20) m ORDER BY id',
        [o.conversationId],
      )
    ).rows;
    while (history[0]?.role === 'assistant') history.shift();
    await this.pool.query(
      `INSERT INTO conversation_messages (conversation_id,role,content) VALUES ($1,'user',$2)`,
      [o.conversationId, o.text],
    );

    if (state.pending && new Date(state.pending.expires_at) <= new Date()) state.pending = null;
    const signal = AbortSignal.any([o.signal, AbortSignal.timeout(this.config.GENIE_TIMEOUT_MS)]);
    let streamed = '';
    const options: GenieEvent[] = [];
    const emit = (e: GenieEvent) => {
      if (e.type === 'text') streamed += e.delta;
      if (e.type === 'options') options.push(e);
      o.emit(e);
    };
    const s = await Session.open({
      mcpUrl: this.mcpUrl(),
      token: o.token,
      state,
      userText: o.text,
      emit,
      maxCalls: this.config.GENIE_MAX_TOOL_CALLS,
      signal,
    });
    let engine = this.engine;
    let usage: Usage | null = null;
    let reply: string;
    try {
      const {
        user_id: _id,
        email: _email,
        status: _status,
        ...profile
      } = await getProfile(this.pool, o.userId);
      s.tastes = profile;
      const direct = await this.answerPending(s);
      if (direct !== null) {
        [reply, engine] = [direct, 'confirmation'];
      } else {
        const parsed = await this.recordLimits(s, o.userId);
        if (parsed.action === 'usual' && !profile.remember_orders) {
          reply =
            "You asked me not to use past orders for suggestions, so I won't look them up. You can change that in your profile, or tell me what you would like.";
          engine = 'preferences';
        } else if (this.provider) {
          try {
            const context = {
              profile,
              local_time: mealTime(new Date()).local,
              order_limits: state.limits,
              stage: state.stage,
              last_options: state.options,
              last_order_id: state.last_order_id,
            };
            reply = await runLlm(
              this.provider,
              s,
              history,
              context,
              signal,
              12,
              (u) => (usage = u),
            );
          } catch (e) {
            if (o.signal.aborted) throw e;
            this.log.error({ err: e }, 'model call failed');
            if (s.changedCart) {
              const c = await s.call('view_cart').catch(() => null);
              reply = `I lost my train of thought partway through, so please check before we go on. ${c?.ok ? cartText(c.data as never) : 'Your cart is shown on the right.'}`;
            } else [reply, engine] = [await runRules(s, parsed), 'rules (model unavailable)'];
          }
        } else reply = await runRules(s, parsed);
      }
      // A "yes" is only ever an answer to the preview directly above it. Once the conversation
      // has moved on, the preview has to be shown again before anything can be placed.
      if (!s.preview && state.pending && state.stage !== 'AWAITING_HIGH_VALUE_CONFIRMATION') {
        state.pending = null;
        if (state.stage === 'AWAITING_CONFIRMATION') s.setStage('MODIFYING_CART');
      }
      reply = truthful(reply, s);
      if (reply !== streamed.trim())
        o.emit({
          type: 'text',
          delta: streamed
            ? `\n\n${reply.startsWith(streamed.trim()) ? reply.slice(streamed.trim().length).trim() : reply}`
            : reply,
        });
    } finally {
      await s.close().catch(() => undefined);
      await this.pool.query(
        'UPDATE conversations SET state=$2, updated_at=now(), title=CASE WHEN title=$4 THEN $3 ELSE title END WHERE id=$1',
        [o.conversationId, JSON.stringify(state), o.text.slice(0, 60), 'New conversation'],
      );
    }
    const last = options.at(-1);
    const meta = {
      engine,
      tools: s.trace,
      preview: s.preview,
      preview_text: s.previewText,
      order: s.placed,
      options: last?.type === 'options' ? last.options : null,
      usage,
    };
    await this.pool.query(
      `INSERT INTO conversation_messages (conversation_id,role,content,meta) VALUES ($1,'assistant',$2,$3)`,
      [o.conversationId, reply, JSON.stringify(meta)],
    );
    return { reply, engine, meta };
  }

  /** A plain yes or no to a preview is handled in code, whichever engine is configured. */
  private async answerPending(s: Session): Promise<string | null> {
    const p = s.state.pending;
    if (!p) return null;
    if (isDecline(s.userText)) {
      s.state.pending = null;
      s.setStage('MODIFYING_CART');
      return "No problem, I haven't placed anything. Your cart is saved. Tell me what to change.";
    }
    if (!isConfirmation(s.userText, s.state.pending?.total)) return null;
    const r = await s.call('place_order');
    if (r.ok && s.placed) {
      const o = s.placed;
      return `Order placed. Your order id is **${o.order_id}**: ${o.items.map((i) => `${i.quantity} x ${i.name}`).join(', ')} from ${o.restaurant.name}, total ₹${o.total.toLocaleString('en-IN')}. It should arrive in about ${o.eta_minutes} minutes. Ask me to track it any time.`;
    }
    if (r.ok) return null;
    if (r.error.code === 'NEEDS_HIGH_VALUE_CONFIRMATION') {
      return `This order comes to **₹${p.total.toLocaleString('en-IN')}**, which is above ₹2,000${p.over_budget ? ` and over your usual ₹${s.tastes.budget.toLocaleString('en-IN')} budget` : ''}, so I need you to confirm once more. Reply "yes, place the order" to go ahead at that amount.`;
    }
    const again = await s.call<{ preview: never }>('preview_order');
    return `I didn't place the order. ${r.error.message.replace(/ Call preview_order.*$/, '')}${again.ok ? `\n\nHere is the updated order:\n${cartText(again.data.preview)}\n\nShall I place it?` : ` ${again.error.message}`}`;
  }

  /** Limits the user states are recorded with the server before any engine acts on the message. */
  private async recordLimits(s: Session, userId: string): Promise<Parsed> {
    const parsed = parse(s.userText);
    const { limits: l } = extractLimits(s.userText);
    const st = s.state.limits;
    const { rows } = await this.pool.query(
      'SELECT EXISTS (SELECT 1 FROM cart_items i JOIN carts c ON c.id=i.cart_id WHERE c.user_id=$2 AND i.added_by=$1) AS has',
      [userId, await cartOwner(this.pool, userId)],
    );
    const next: Record<string, unknown> = {};
    // "Add a drink under 100" limits the drink, not the whole order.
    const wholeOrder =
      !rows[0].has || parsed.action === 'refine' || (parsed.action === 'order' && !parsed.category);
    if (l.maxPrice !== undefined && wholeOrder) next.max_total = st.max_total = l.maxPrice;
    if (l.maxEta !== undefined) next.max_eta_minutes = st.max_eta_minutes = l.maxEta;
    if (l.allergens)
      next.allergens = st.allergens = [
        ...new Set([...(st.allergens ?? []), ...l.allergens]),
      ].sort();
    if (l.diet === 'nonveg') st.nonveg_only = true;
    else if (l.diet) {
      next.diet = st.diet = stricterDiet(l.diet, st.diet);
      delete st.nonveg_only;
    }
    if (l.minSpice !== undefined || l.maxSpice !== undefined)
      [st.min_spice, st.max_spice] = [l.minSpice ?? null, l.maxSpice ?? null];
    if (l.minRating !== undefined) st.min_rating = l.minRating;
    // Asking for something by name again takes it off the list.
    const avoid = [...new Set([...(st.avoid ?? []), ...parsed.avoid])].filter(
      (w) => !parsed.terms.includes(w),
    );
    if (avoid.length) st.avoid = avoid;
    else delete st.avoid;
    if (parsed.avoid.length)
      s.notes.add(
        `I'll skip dishes that name ${parsed.avoid.join(' or ')}, but restaurants don't always list ingredients, so please ask them if it matters.`,
      );
    if (Object.keys(next).length) await s.call('set_order_limits', next);
    return parsed;
  }
}

/** A reply may only claim an order was placed when one really was. */
export function truthful(reply: string, s: Pick<Session, 'placed' | 'trace'>): string {
  // Talking about an earlier order that was just looked up is fine.
  if (s.trace.some((t) => t.ok && ['track_order', 'list_orders', 'cancel_order'].includes(t.name)))
    return reply;
  const claims =
    /\border\b[^.!?\n]{0,40}\b(?:has been|is|was|successfully)\s+(?:now\s+)?(?:successfully\s+)?placed\b|\bI(?:'ve| have)? placed (?:your|the) order\b|\border placed\b/i;
  if (s.placed || !claims.test(reply)) return reply;
  return `${reply}\n\n**Correction: no new order was placed in this step.** Nothing is ordered until you confirm a preview.`;
}
