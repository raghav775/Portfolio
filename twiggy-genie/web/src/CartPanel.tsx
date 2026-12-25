import { useEffect, useRef, useState } from 'react';
import { api, ApiError, type Cart, rs } from './api';
import { DietMark, Notice, pretty, Row } from './ui';

export function CartPanel({
  cart,
  onCart,
  open,
  onClose,
  onReview,
}: {
  cart: Cart | null;
  onCart: (c: Cart) => void;
  open: boolean;
  onClose: () => void;
  onReview: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  const body = <CartBody cart={cart} onCart={onCart} onReview={onReview} />;
  return (
    <>
      <aside
        aria-label="Your cart"
        className="border-line hidden w-88 shrink-0 overflow-y-auto border-l bg-white p-5 lg:block"
      >
        {body}
      </aside>
      <dialog
        ref={dialog}
        onClose={onClose}
        aria-label="Your cart"
        className="m-0 mt-auto max-h-[85dvh] w-full max-w-none rounded-t-3xl p-5 backdrop:bg-black/50 lg:hidden"
      >
        <button className="btn-soft float-right" onClick={onClose}>
          Close
        </button>
        {open && body}
      </dialog>
    </>
  );
}

function CartBody({
  cart,
  onCart,
  onReview,
}: {
  cart: Cart | null;
  onCart: (c: Cart) => void;
  onReview: () => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function change(fn: () => Promise<Cart>) {
    setBusy(true);
    setError('');
    try {
      onCart(await fn());
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That did not work.');
    }
    setBusy(false);
  }
  const group = cart && <GroupBox cart={cart} busy={busy} change={change} error={error} />;
  const isGuest = cart?.group?.role === 'member';
  if (!cart?.items.length)
    return (
      <>
        <h2 className="text-xl font-bold">{cart?.group ? 'Group cart' : 'Your cart'}</h2>
        <p className="text-dim mt-2">
          Nothing here yet. Ask Genie for something, or browse the menus.
        </p>
        {group}
      </>
    );
  return (
    <div aria-live="polite">
      <h2 className="text-xl font-bold">{cart.group ? 'Group cart' : 'Your cart'}</h2>
      <p className="text-dim mb-4">from {cart.restaurant?.name}</p>
      <ul className="divide-line divide-y">
        {cart.items.map((i) => (
          <li key={i.item_id} className="py-3 first:pt-0">
            <div className="flex items-start gap-2">
              <span className="mt-1">
                <DietMark diet={i.diet} />
              </span>
              <span className="flex-1 font-medium">
                {i.name}
                {i.added_by && (
                  <span className="text-dim block text-sm font-normal">
                    for {i.yours ? 'you' : i.added_by}
                  </span>
                )}
                {i.customization && (
                  <span className="text-dim block text-sm font-normal">{i.customization}</span>
                )}
              </span>
              <span className="tabular-nums">{rs(i.item_total)}</span>
            </div>
            <div className="mt-2 flex items-center gap-1 pl-6">
              <button
                className="btn-soft size-11 px-0"
                disabled={busy || (isGuest && !i.yours)}
                aria-label={`One less ${i.name}`}
                onClick={() =>
                  void change(() =>
                    api('PATCH', `/api/cart/items/${i.item_id}`, { quantity: i.quantity - 1 }),
                  )
                }
              >
                −
              </button>
              <span className="w-8 text-center font-semibold tabular-nums" aria-label="Quantity">
                {i.quantity}
              </span>
              <button
                className="btn-soft size-11 px-0"
                disabled={busy || (isGuest && !i.yours)}
                aria-label={`One more ${i.name}`}
                onClick={() =>
                  void change(() =>
                    api('PATCH', `/api/cart/items/${i.item_id}`, { quantity: i.quantity + 1 }),
                  )
                }
              >
                +
              </button>
              <span className="text-dim ml-2 text-sm">{rs(i.unit_price)} each</span>
            </div>
          </li>
        ))}
      </ul>
      <dl className="border-line mt-3 space-y-1 border-t pt-3">
        <Row label="Subtotal" value={rs(cart.subtotal)} />
        <Row label="Delivery" value={rs(cart.delivery_fee)} />
        <Row label="Service fee" value={rs(cart.service_fee)} />
        <Row label="Total" value={rs(cart.total)} strong />
      </dl>
      <p className="text-dim mt-2 text-sm">
        About {cart.eta_minutes} min to {cart.delivery_address.line}
      </p>
      <div className="mt-4 space-y-2">
        {error && <Notice>{error}</Notice>}
        {cart.validation.ok ? (
          <Notice tone="good">
            {cart.group
              ? 'Every dish fits the person it is for'
              : `Fits your ${cart.limits.diet} diet`}
            {!cart.group && cart.limits.allergens.length
              ? `, avoids ${cart.limits.allergens.map(pretty).join(', ')}`
              : ''}
            {isGuest
              ? '.'
              : cart.over_budget_by
                ? `. ${rs(cart.over_budget_by)} over your usual ${rs(cart.limits.budget)} budget.`
                : ` and your ${rs(cart.limits.max_total ?? cart.limits.budget)} ${cart.limits.max_total ? 'limit' : 'budget'}.`}
          </Notice>
        ) : (
          <Notice>{cart.validation.issues.map((i) => i.message).join(' ')}</Notice>
        )}
        {isGuest ? (
          <p className="text-dim text-sm">{cart.group!.host} will review and place this order.</p>
        ) : (
          <button
            className="btn-main w-full"
            disabled={busy || !cart.validation.ok}
            onClick={onReview}
          >
            Review order
          </button>
        )}
        <button
          className="btn w-full text-sm underline"
          disabled={busy}
          onClick={() => void change(() => api('DELETE', '/api/cart'))}
        >
          {isGuest ? 'Remove my dishes' : 'Empty cart'}
        </button>
      </div>
      {group}
    </div>
  );
}

function GroupBox({
  cart,
  busy,
  change,
  error,
}: {
  cart: Cart;
  busy: boolean;
  change: (fn: () => Promise<Cart>) => Promise<void>;
  error: string;
}) {
  const [code, setCode] = useState('');
  const g = cart.group;
  const latest = useRef(change);
  latest.current = change;
  // Other people change this cart too, so keep it fresh while the group is open.
  useEffect(() => {
    if (!g) return;
    const t = setInterval(() => {
      if (!document.hidden) void latest.current(() => api('GET', '/api/cart'));
    }, 5000);
    return () => clearInterval(t);
  }, [!g]);
  return (
    <section aria-label="Group order" className="border-line mt-6 border-t pt-4">
      {g ? (
        <>
          <h3 className="font-bold">{g.role === 'host' ? 'Your group' : `${g.host}'s group`}</h3>
          {g.invite_code && (
            <p className="bg-haze mt-2 rounded-xl p-3 text-sm">
              Share this code to let people add dishes:
              <strong className="mt-1 block text-xl tracking-widest select-all">
                {g.invite_code}
              </strong>
            </p>
          )}
          <ul className="mt-2 text-sm">
            {g.people.map((p, i) => (
              <li key={i} className="flex justify-between py-1">
                <span>{p.you ? 'You' : p.name}</span>
                <span className="tabular-nums">{rs(p.subtotal)}</span>
              </li>
            ))}
          </ul>
          <button
            className="btn-soft mt-2 w-full"
            disabled={busy}
            onClick={() => void change(() => api('DELETE', '/api/group'))}
          >
            {g.role === 'host' ? 'Close group and remove their dishes' : 'Leave with my dishes'}
          </button>
        </>
      ) : (
        <>
          <h3 className="font-bold">Order as a group</h3>
          <p className="text-dim mt-1 text-sm">
            Everyone adds their own dishes, each checked against their own diet and allergies. One
            person places the order.
          </p>
          <button
            className="btn-soft mt-3 w-full"
            disabled={busy}
            onClick={() => void change(() => api('POST', '/api/group'))}
          >
            Start a group order
          </button>
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void change(() => api('POST', '/api/group/join', { code }));
            }}
          >
            <input
              className="field uppercase"
              aria-label="Group code"
              placeholder="Group code"
              value={code}
              maxLength={12}
              onChange={(e) => setCode(e.target.value)}
            />
            <button className="btn-soft" disabled={busy || code.trim().length < 8}>
              Join
            </button>
          </form>
          {error && !cart.items.length && (
            <div className="mt-2">
              <Notice>{error}</Notice>
            </div>
          )}
        </>
      )}
    </section>
  );
}
