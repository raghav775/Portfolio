import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type Cart, type Dish, type Restaurant, rs } from './api';
import { DietMark, Notice, pretty, Spice } from './ui';

interface Page {
  restaurants: Restaurant[];
  total_dishes: number;
  next_offset: number | null;
}

export function Browse({ onCart }: { onCart: (c: Cart) => void }) {
  const [cuisines, setCuisines] = useState<string[]>([]);
  const [params, setParams] = useState('limit=30');
  const [page, setPage] = useState<Page | null>(null);
  const [menu, setMenu] = useState<{ restaurant: Restaurant; items: Dish[] } | null>(null);
  const [error, setError] = useState('');

  const attempt = useCallback(async (fn: () => Promise<void>) => {
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Something went wrong.');
    }
  }, []);
  useEffect(
    () =>
      void api<{ cuisines: string[] }>('GET', '/api/facets')
        .then((f) => setCuisines(f.cuisines))
        .catch(() => undefined),
    [],
  );
  useEffect(
    () => void attempt(async () => setPage(await api<Page>('GET', `/api/restaurants?${params}`))),
    [params, attempt],
  );

  function search(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const q = new URLSearchParams({ limit: '30' });
    new FormData(e.currentTarget).forEach((v, k) => v && q.set(k, String(v)));
    setMenu(null);
    setParams(q.toString());
  }
  const add = (d: Dish) =>
    attempt(async () =>
      onCart(await api<Cart>('POST', '/api/cart/items', { dish_id: d.dish_id, quantity: 1 })),
    );
  const openMenu = (r: Restaurant) =>
    attempt(async () =>
      setMenu(await api('GET', `/api/restaurants/${encodeURIComponent(r.restaurant_id)}/menu`)),
    );
  const more = () =>
    attempt(async () => {
      const next = await api<Page>('GET', `/api/restaurants?${params}&offset=${page!.next_offset}`);
      setPage({ ...next, restaurants: [...page!.restaurants, ...next.restaurants] });
    });

  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6">
      <form onSubmit={search} className="grid grid-cols-2 gap-3 sm:grid-cols-6">
        <label className="col-span-2 text-sm font-medium">
          Dish or restaurant
          <input name="query" className="field mt-1" maxLength={200} />
        </label>
        <label className="text-sm font-medium">
          Cuisine
          <select name="cuisine" className="field mt-1">
            <option value="">Any</option>
            {cuisines.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label className="text-sm font-medium">
          Up to (₹)
          <input name="max_price" type="number" min={1} className="field mt-1" />
        </label>
        <label className="text-sm font-medium">
          Within (min)
          <input name="max_eta_minutes" type="number" min={1} max={300} className="field mt-1" />
        </label>
        <label className="text-sm font-medium">
          Sort by
          <select name="sort" className="field mt-1">
            <option value="">Best match</option>
            <option value="rating">Rating</option>
            <option value="price">Price</option>
            <option value="eta">Fastest</option>
          </select>
        </label>
        <button className="btn-main col-span-2 sm:col-span-1">Search</button>
      </form>
      <div className="my-4" aria-live="polite">
        {error && <Notice>{error}</Notice>}
      </div>
      {menu ? (
        <>
          <button className="btn-soft" onClick={() => setMenu(null)}>
            Back to results
          </button>
          <h2 className="mt-4 text-2xl font-bold">{menu.restaurant.name}</h2>
          <Facts r={menu.restaurant} />
          <DishList dishes={menu.items} onAdd={add} />
        </>
      ) : page ? (
        <>
          <p className="text-dim mb-4">
            {page.total_dishes} {page.total_dishes === 1 ? 'dish fits' : 'dishes fit'} your diet,
            allergies and budget
          </p>
          {page.restaurants.map((r, i) => (
            <section key={`${r.restaurant_id}-${i}`} className="mb-8">
              <div className="flex items-end justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold">{r.name}</h2>
                  <Facts r={r} />
                </div>
                <button
                  className="btn-soft shrink-0"
                  onClick={() => void openMenu(r)}
                  aria-label={`Full menu of ${r.name}`}
                >
                  Full menu
                </button>
              </div>
              <DishList dishes={r.matching_dishes} onAdd={add} />
            </section>
          ))}
          {page.next_offset !== null && (
            <button className="btn-soft w-full" onClick={() => void more()}>
              Show more
            </button>
          )}
        </>
      ) : (
        !error && <p className="text-dim">Finding food near you…</p>
      )}
    </div>
  );
}

const Facts = ({ r }: { r: Restaurant }) => (
  <p className="text-dim text-sm">
    {[
      r.cuisines.join(', '),
      r.area,
      `${r.distance_km} km`,
      r.rating && `rated ${r.rating}`,
      `delivery ${rs(r.delivery_fee)}`,
      !r.is_open && 'closed now',
    ]
      .filter(Boolean)
      .join(' · ')}
  </p>
);

function DishList({ dishes, onAdd }: { dishes: Dish[]; onAdd: (d: Dish) => Promise<void> }) {
  return (
    <ul className="card divide-line mt-3 divide-y">
      {dishes.map((d) => {
        const ok = d.suitable_for_you && d.is_available;
        return (
          <li key={d.dish_id} className="flex items-start gap-3 p-4">
            <span className="mt-1">
              <DietMark diet={d.diet} />
            </span>
            <div className="min-w-0 flex-1">
              <p className={`font-semibold ${ok ? '' : 'text-dim'}`}>{d.name}</p>
              <p className="text-dim text-sm">
                <Spice level={d.spice_level} /> · about {d.eta_minutes} min
                {d.rating ? ` · rated ${d.rating}` : ''}
                {d.jain_friendly ? ' · Jain-friendly' : ''}
              </p>
              {d.ingredients.length > 0 && (
                <p className="text-dim mt-1 text-sm">{d.ingredients.join(', ')}</p>
              )}
              {d.allergens.length > 0 && (
                <p className="mt-1 text-sm">Contains {d.allergens.map(pretty).join(', ')}</p>
              )}
              {!d.is_available && <p className="text-chili mt-1 text-sm">Sold out</p>}
              {d.not_suitable_because.map((n) => (
                <p key={n} className="text-chili mt-1 text-sm">
                  {n}
                </p>
              ))}
            </div>
            <div className="text-right">
              <p className="font-semibold tabular-nums">{rs(d.price)}</p>
              {ok && (
                <button
                  className="btn-soft mt-2 px-4"
                  onClick={() => void onAdd(d)}
                  aria-label={`Add ${d.name} to cart`}
                >
                  Add
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
