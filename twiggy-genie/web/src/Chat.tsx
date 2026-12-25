import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  api,
  ApiError,
  type Cart,
  type Meta,
  type Option,
  type Order,
  rs,
  streamTurn,
  type Tool,
} from './api';
import { DietMark, Notice, pretty, RichText, Row, Spice } from './ui';

interface Msg {
  role: 'user' | 'assistant';
  content: string;
  tools: Tool[];
  meta: Meta;
  pending?: boolean;
  error?: string;
}
interface Conversation {
  id: string;
  title: string;
}
const STARTERS = [
  'Something spicy under ₹300 in 45 minutes',
  'Suggest a light dinner, not too spicy',
  'Kuch meetha dikhao under 200',
  'Order my usual',
];

/** Browser speech recognition, where it exists. Audio is handled by the browser, not by Twiggy. */
interface Recognition {
  lang: string;
  onresult: (e: { results: { 0: { 0: { transcript: string } } } }) => void;
  onend: () => void;
  start(): void;
  stop(): void;
}
const w = window as unknown as Record<string, (new () => Recognition) | undefined>;
const Speech = w.SpeechRecognition ?? w.webkitSpeechRecognition;

/** Reads a reply out, when the question was spoken and the browser can do it. */
function sayAloud(reply: string) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(reply.replace(/[*_#`]/g, '').replace(/₹/g, 'rupees '));
  u.lang = 'en-IN';
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

export function Chat({
  name,
  cart,
  onCart,
  ask,
  onAsked,
  onTrack,
}: {
  name: string;
  cart: Cart | null;
  onCart: (c: Cart) => void;
  ask: string | null;
  onAsked: () => void;
  onTrack: () => void;
}) {
  const [list, setList] = useState<Conversation[]>([]);
  const [id, setId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [listening, setListening] = useState(false);
  const recognition = useRef<Recognition | null>(null);
  const end = useRef<HTMLDivElement>(null);

  const refresh = useCallback(
    async () =>
      setList(
        (await api<{ conversations: Conversation[] }>('GET', '/api/genie/conversations'))
          .conversations,
      ),
    [],
  );
  useEffect(() => void refresh().catch(() => undefined), [refresh]);
  useEffect(() => {
    // Braces matter: newer browsers return a promise here, which React would treat as a cleanup function.
    end.current?.scrollIntoView({ block: 'end' });
  }, [msgs, busy]);

  async function open(next: string) {
    const c = await api<{ messages: { role: Msg['role']; content: string; meta: Meta }[] }>(
      'GET',
      `/api/genie/conversations/${next}`,
    );
    setId(next);
    setMsgs(
      c.messages.map((m) => ({
        ...m,
        tools: (m.meta.tools ?? []).map((t) => ({
          name: t.name,
          args: t.args,
          status: t.ok ? 'ok' : 'error',
          ms: t.ms,
          ...(t.error ? { summary: pretty(t.error).toLowerCase() } : {}),
        })),
      })),
    );
  }

  /** The message being sent was dictated, so its answer is read out. */
  const spoken = useRef(false);
  const send = useCallback(
    async (message: string) => {
      const body = message.trim();
      if (!body || busy) return;
      setBusy(true);
      setText('');
      setMsgs((m) => [
        ...m,
        { role: 'user', content: body, tools: [], meta: {} },
        { role: 'assistant', content: '', tools: [], meta: {}, pending: true },
      ]);
      const patch = (fn: (m: Msg) => Msg) =>
        setMsgs((all) => all.map((m, i) => (i === all.length - 1 ? fn(m) : m)));
      try {
        let conv = id;
        if (!conv) {
          conv = (await api<{ id: string }>('POST', '/api/genie/conversations')).id;
          setId(conv);
        }
        await streamTurn(conv, body, (event, data: unknown) => {
          if (event === 'text')
            patch((m) => ({ ...m, content: m.content + (data as { delta: string }).delta }));
          else if (event === 'cart') onCart((data as { cart: Cart }).cart);
          else if (event === 'tool') {
            const t = data as Tool;
            patch((m) => ({ ...m, tools: [...m.tools.filter((x) => x.id !== t.id), t] }));
          } else if (event === 'done') {
            const d = data as { reply: string; meta: Meta };
            patch((m) => ({ ...m, content: d.reply, meta: d.meta, pending: false }));
            if (spoken.current) sayAloud(d.reply);
            spoken.current = false;
          }
        });
      } catch (e) {
        patch((m) => ({
          ...m,
          pending: false,
          error: e instanceof ApiError ? e.message : 'Genie could not answer. Please try again.',
        }));
      }
      await api<Cart>('GET', '/api/cart')
        .then(onCart)
        .catch(() => undefined);
      setBusy(false);
      void refresh().catch(() => undefined);
    },
    [busy, id, onCart, refresh],
  );
  useEffect(() => {
    if (!ask || busy) return;
    onAsked();
    void send(ask);
  }, [ask, busy, onAsked, send]);

  function listen() {
    if (listening) return recognition.current?.stop();
    window.speechSynthesis?.cancel();
    const r = new Speech!();
    r.lang = 'en-IN';
    // A dictated message still has to be sent by hand, so a misheard "yes" cannot order anything.
    r.onresult = (e) => {
      setText(e.results[0][0].transcript);
      spoken.current = true;
    };
    r.onend = () => setListening(false);
    recognition.current = r;
    setListening(true);
    r.start();
  }

  const lastIndex = msgs.length - 1;
  return (
    <div className="mx-auto flex h-full max-w-3xl flex-col px-3 sm:px-6">
      <div className="flex items-center gap-2 py-3">
        <label className="sr-only" htmlFor="history">
          Past conversations
        </label>
        <select
          id="history"
          className="field max-w-64 py-1 text-sm"
          value={id ?? ''}
          onChange={(e) =>
            e.target.value ? void open(e.target.value) : (setId(null), setMsgs([]))
          }
          disabled={busy}
        >
          <option value="">New conversation</option>
          {list.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </div>
      <div
        className="min-h-0 flex-1 overflow-y-auto pb-4"
        role="log"
        aria-label="Conversation with Genie"
        aria-busy={busy}
      >
        {!msgs.length && (
          <div className="pt-6 sm:pt-16">
            <h1 className="text-3xl font-extrabold text-balance sm:text-5xl">
              What are you hungry for, {name.split(' ')[0]}?
            </h1>
            <p className="text-dim mt-3 max-w-prose">
              Mention a budget, a time or an allergy and Genie will stick to it. You see the full
              bill before anything is ordered.
            </p>
            <div className="mt-6 flex flex-wrap gap-2">
              {STARTERS.map((s) => (
                <button key={s} className="btn-soft font-medium" onClick={() => void send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m, i) =>
          m.role === 'user' ? (
            <div
              key={i}
              className="bg-marigold text-plum mt-5 ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-sm px-4 py-3 font-medium"
            >
              {m.content}
            </div>
          ) : (
            <Reply
              key={i}
              msg={m}
              live={i === lastIndex && !busy}
              current={cart}
              onSend={(t) => void send(t)}
              onRetry={() => void send(msgs[i - 1]!.content)}
              onTrack={onTrack}
            />
          ),
        )}
        <div ref={end} />
      </div>
      <form
        className="border-line mb-3 flex items-end gap-2 rounded-3xl border bg-white p-2 shadow-sm"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <label className="sr-only" htmlFor="composer">
          Message Genie
        </label>
        <textarea
          id="composer"
          rows={1}
          maxLength={2000}
          className="field-sizing-content max-h-36 min-h-11 flex-1 resize-none px-3 py-2.5 outline-none"
          placeholder="Ask Genie"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(text);
            }
          }}
        />
        {Speech && (
          <button
            type="button"
            className={`btn-soft px-4 ${listening ? 'border-chili text-chili' : ''}`}
            onClick={listen}
            aria-pressed={listening}
          >
            {listening ? 'Stop' : 'Speak'}
          </button>
        )}
        <button className="btn-main" disabled={busy || !text.trim()}>
          Send
        </button>
      </form>
    </div>
  );
}

function Reply({
  msg,
  live,
  onSend,
  onRetry,
  onTrack,
  current,
}: {
  msg: Msg;
  live: boolean;
  /** The cart as it is now, which someone else in a group may have changed. */
  current: Cart | null;
  onSend: (t: string) => void;
  onRetry: () => void;
  onTrack: () => void;
}) {
  const { preview, order, options, preview_text } = msg.meta;
  // The card shows the bill, so the same lines are not repeated as text.
  const text = preview && preview_text ? msg.content.replace(preview_text, '') : msg.content;
  return (
    <div className="mt-5 max-w-[95%] space-y-3">
      {msg.tools.length > 0 && <Trace tools={msg.tools} running={!!msg.pending} />}
      {msg.pending && !text && (
        <p className="thinking text-dim" role="status">
          Genie is working<span>.</span>
          <span>.</span>
          <span>.</span>
        </p>
      )}
      {options?.length ? (
        <RichText text={text.replace(/^\d+\. .*$/gm, '').replace(/\n{2,}/g, '\n\n')} />
      ) : (
        <RichText text={text} />
      )}
      {options && options.length > 0 && <Options options={options} live={live} onSend={onSend} />}
      {preview && (
        <Preview
          cart={preview.preview}
          live={live && !order}
          changed={!!current && billOf(current) !== billOf(preview.preview)}
          onSend={onSend}
        />
      )}
      {order && <Placed order={order} onTrack={onTrack} />}
      {msg.error && (
        <Notice>
          {msg.error}{' '}
          {live && (
            <button className="min-h-9 font-semibold underline" onClick={onRetry}>
              Send again
            </button>
          )}
        </Notice>
      )}
    </div>
  );
}

const TOOL_TEXT: Record<string, string> = {
  search_restaurants: 'Searched dishes',
  get_menu: 'Read the menu',
  add_to_cart: 'Added to cart',
  view_cart: 'Checked the cart',
  update_cart_item: 'Changed the cart',
  clear_cart: 'Emptied the cart',
  set_order_limits: 'Saved your limits',
  set_delivery_address: 'Changed the address',
  preview_order: 'Prepared the bill',
  place_order: 'Placed the order',
  track_order: 'Checked the order',
  cancel_order: 'Cancelled the order',
  list_orders: 'Looked at past orders',
  get_profile: 'Read your profile',
};
function Trace({ tools, running }: { tools: Tool[]; running: boolean }) {
  return (
    <details className="text-dim text-sm" open={running}>
      <summary className="min-h-8 w-fit cursor-pointer py-1">
        {tools.length} {tools.length === 1 ? 'step' : 'steps'}
        {!running && tools.some((t) => t.status === 'error') ? ', one or more refused' : ''}
      </summary>
      <ol className="border-line mt-1 space-y-1.5 border-l-2 pl-3">
        {tools.map((t, i) => (
          <li key={t.id ?? i}>
            <span
              className={t.status === 'error' ? 'text-chili font-medium' : 'text-ink font-medium'}
            >
              {t.status === 'error' ? 'Refused: ' : ''}
              {TOOL_TEXT[t.name] ?? t.name}
            </span>{' '}
            <code className="text-xs">{t.name}</code>
            {t.ms !== undefined && <span className="text-xs"> {t.ms} ms</span>}
            {t.status === 'running' && <span role="status"> running</span>}
            {t.summary && <span className="block">{t.summary}</span>}
            {Object.keys(t.args).length > 0 && (
              <code className="block text-xs break-all opacity-80">{JSON.stringify(t.args)}</code>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

function Options({
  options,
  live,
  onSend,
}: {
  options: Option[];
  live: boolean;
  onSend: (t: string) => void;
}) {
  return (
    <ul className="card divide-line divide-y">
      {options.map((o) => (
        <li key={o.dish_id} className="flex items-center gap-3 p-3">
          <DietMark diet={o.diet} />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{o.name}</p>
            <p className="text-dim text-sm">
              {o.restaurant}, about {o.eta_minutes} min{o.rating ? `, rated ${o.rating}` : ''}{' '}
              <Spice level={o.spice_level} />
            </p>
          </div>
          <span className="font-semibold tabular-nums">{rs(o.price)}</span>
          {live && (
            <button
              className="btn-soft px-4"
              onClick={() => onSend(`I'll have the ${o.name}`)}
              aria-label={`Choose ${o.name}`}
            >
              Choose
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** What a bill commits to. The server compares the same things before it places an order. */
const billOf = (c: Cart) =>
  JSON.stringify([
    c.total,
    c.delivery_address.line,
    c.items.map((i) => [i.item_id, i.quantity, i.unit_price]),
  ]);

function Preview({
  cart,
  live,
  changed,
  onSend,
}: {
  cart: Cart;
  live: boolean;
  changed: boolean;
  onSend: (t: string) => void;
}) {
  return (
    <section aria-label="Order preview" className="card overflow-hidden">
      <div className="p-4">
        <h3 className="text-lg font-bold">{cart.restaurant?.name}</h3>
        <ul className="mt-2 space-y-1">
          {cart.items.map((i) => (
            <li key={i.item_id} className="flex items-center gap-2">
              <DietMark diet={i.diet} />
              <span className="flex-1">
                {i.quantity} × {i.name}
                {i.added_by && !i.yours && <span className="text-dim"> for {i.added_by}</span>}
              </span>
              <span className="tabular-nums">{rs(i.item_total)}</span>
            </li>
          ))}
        </ul>
        <dl className="border-line mt-3 space-y-1 border-t pt-3">
          <Row label="Subtotal" value={rs(cart.subtotal)} />
          <Row label="Delivery" value={rs(cart.delivery_fee)} />
          <Row label="Service fee" value={rs(cart.service_fee)} />
          <Row label="Total to pay" value={rs(cart.total)} strong />
        </dl>
        <p className="text-dim mt-3 text-sm">
          Arrives in about {cart.eta_minutes} min at {cart.delivery_address.line}.{' '}
          {cart.group
            ? 'Each dish was checked for the person it is for.'
            : `Checked for your ${cart.limits.diet} diet${cart.limits.allergens.length ? ` and allergies (${cart.limits.allergens.map(pretty).join(', ')})` : ''}.`}
        </p>
        {cart.over_budget_by > 0 && (
          <p className="text-chili mt-2 font-semibold">
            {rs(cart.over_budget_by)} over your usual {rs(cart.limits.budget)} budget
          </p>
        )}
      </div>
      {live && changed && (
        <div className="bg-haze flex flex-wrap items-center gap-3 p-3">
          <p className="text-sm font-semibold">The cart has changed since this bill.</p>
          <button className="btn-main" onClick={() => onSend('Review my order')}>
            See the new bill
          </button>
        </div>
      )}
      {live && !changed && (
        <div className="bg-haze flex flex-wrap gap-2 p-3">
          <button className="btn-main" onClick={() => onSend('Yes, place the order')}>
            Place order for {rs(cart.total)}
          </button>
          <button className="btn-soft" onClick={() => onSend('Not now')}>
            Not yet
          </button>
        </div>
      )}
    </section>
  );
}

function Placed({ order, onTrack }: { order: Order; onTrack: () => void }) {
  return (
    <div className="bg-veg flex flex-wrap items-center gap-3 rounded-2xl p-4 text-white">
      <p className="flex-1">
        <strong className="block text-lg">{order.restaurant.name} has your order</strong>
        {order.order_id}, {rs(order.total)}
      </p>
      <button className="btn text-ink bg-white" onClick={onTrack}>
        Track it
      </button>
    </div>
  );
}
