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
  if (!cart?.items.length)
    return (
      <>
        <h2 className="text-xl font-bold">Your cart</h2>
        <p className="text-dim mt-2">
          Nothing here yet. Ask Genie for something, or browse the menus.
        </p>
      </>
    );
  return (
    <div aria-live="polite">
      <h2 className="text-xl font-bold">Your cart</h2>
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
                {i.customization && (
                  <span className="text-dim block text-sm font-normal">{i.customization}</span>
                )}
              </span>
              <span className="tabular-nums">{rs(i.item_total)}</span>
            </div>
            <div className="mt-2 flex items-center gap-1 pl-6">
              <button
                className="btn-soft size-11 px-0"
                disabled={busy}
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
                disabled={busy}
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
            Fits your {cart.limits.diet} diet
            {cart.limits.allergens.length
              ? `, avoids ${cart.limits.allergens.map(pretty).join(', ')}`
              : ''}
            {cart.over_budget_by
              ? `. ${rs(cart.over_budget_by)} over your usual ${rs(cart.limits.budget)} budget.`
              : ` and your ${rs(cart.limits.max_total ?? cart.limits.budget)} ${cart.limits.max_total ? 'limit' : 'budget'}.`}
          </Notice>
        ) : (
          <Notice>{cart.validation.issues.map((i) => i.message).join(' ')}</Notice>
        )}
        <button
          className="btn-main w-full"
          disabled={busy || !cart.validation.ok}
          onClick={onReview}
        >
          Review order
        </button>
        <button
          className="btn w-full text-sm underline"
          disabled={busy}
          onClick={() => void change(() => api('DELETE', '/api/cart'))}
        >
          Empty cart
        </button>
      </div>
    </div>
  );
}
