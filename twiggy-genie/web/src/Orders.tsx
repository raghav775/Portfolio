import { useEffect, useState } from 'react';
import { api, ApiError, type Order, rs } from './api';
import { Notice } from './ui';

const STEPS = [
  ['PLACED', 'Placed'],
  ['ACCEPTED', 'Accepted'],
  ['PREPARING', 'Cooking'],
  ['OUT_FOR_DELIVERY', 'On the way'],
  ['DELIVERED', 'Delivered'],
] as const;
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });

export function Orders() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ orders: Order[] }>('GET', '/api/orders')
      .then((r) => setOrders(r.orders))
      .catch((e: ApiError) => setError(e.message));
  }, []);
  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-6">
      <h1 className="mb-4 text-2xl font-bold">Your orders</h1>
      {error && <Notice>{error}</Notice>}
      {orders?.length === 0 && (
        <p className="text-dim">No orders yet. Once you place one, you can follow it here.</p>
      )}
      <div className="space-y-4">
        {orders?.map((o) => (
          <OrderCard key={o.order_id} initial={o} />
        ))}
      </div>
    </div>
  );
}

function OrderCard({ initial }: { initial: Order }) {
  const [o, setOrder] = useState(initial);
  const [error, setError] = useState('');
  const active = o.estimated_delivery_at !== null;
  const { order_id } = o;
  useEffect(() => {
    if (!active) return;
    const es = new EventSource(`/api/orders/${order_id}/events`);
    es.addEventListener('order', (e) =>
      setOrder(JSON.parse((e as MessageEvent<string>).data) as Order),
    );
    return () => es.close();
  }, [active, order_id]);

  const reached = new Map(o.status_history.map((h) => [h.status, h.at]));
  const cancelled = o.status === 'CANCELLED';
  async function cancel() {
    if (!confirm('Cancel this order?')) return;
    setError('');
    try {
      setOrder(await api<Order>('POST', `/api/orders/${order_id}/cancel`));
    } catch (e) {
      setError((e as ApiError).message);
    }
  }
  return (
    <article className="card p-4 sm:p-5" aria-label={`Order ${order_id}`}>
      <div className="flex justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold">{o.restaurant.name}</h2>
          <p className="text-dim text-sm">
            {order_id} ·{' '}
            {new Date(o.placed_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })},{' '}
            {time(o.placed_at)}
          </p>
        </div>
        <p className="text-lg font-bold tabular-nums">{rs(o.total)}</p>
      </div>
      <p className="mt-2">{o.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}</p>
      {cancelled ? (
        <p className="text-chili mt-3 font-semibold">
          Cancelled at {time(reached.get('CANCELLED')!)}
        </p>
      ) : (
        <ol className="mt-4 grid grid-cols-5 gap-1" aria-live="polite">
          {STEPS.map(([key, label]) => (
            <li key={key} aria-current={o.status === key ? 'step' : undefined}>
              <div className={`h-1.5 rounded-full ${reached.has(key) ? 'bg-veg' : 'bg-line'}`} />
              <p
                className={`mt-1.5 text-xs sm:text-sm ${o.status === key ? 'font-bold' : 'text-dim'}`}
              >
                {label}
              </p>
              {reached.has(key) && <p className="text-dim text-xs">{time(reached.get(key)!)}</p>}
            </li>
          ))}
        </ol>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {active && (
          <p className="text-dim flex-1 text-sm">
            Expected by {time(o.estimated_delivery_at!)} at {o.delivery_address.line}
            {o.simulation_speed !== 1 &&
              `. This demo runs ${o.simulation_speed}× faster than a real delivery.`}
          </p>
        )}
        {o.can_cancel && (
          <button className="btn-soft" onClick={() => void cancel()}>
            Cancel order
          </button>
        )}
      </div>
      {error && <Notice>{error}</Notice>}
    </article>
  );
}
