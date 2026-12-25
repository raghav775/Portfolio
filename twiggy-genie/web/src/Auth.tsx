import { useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { Notice } from './ui';

export const CITIES = ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'];
export const DIETS = [
  ['veg', 'Vegetarian'],
  ['jain', 'Jain'],
  ['eggetarian', 'Eggetarian'],
  ['nonveg', 'Non-vegetarian'],
] as const;
/** The allergens restaurants report. Others can be typed in, with the warning below. */
export const ALLERGENS = [
  'peanut',
  'tree_nut',
  'dairy',
  'gluten',
  'egg',
  'soy',
  'fish',
  'shellfish',
];

export function Auth({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<'signup' | 'login'>('login');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [allergens, setAllergens] = useState<string[]>([]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError('');
    try {
      if (mode === 'login')
        await api('POST', '/api/auth/login', { email: f.email, password: f.password });
      else
        await api('POST', '/api/auth/signup', {
          name: f.name,
          email: f.email,
          password: f.password,
          address: f.address,
          city: f.city,
          diet: f.diet,
          budget: Number(f.budget),
          allergens,
        });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
      setBusy(false);
    }
  }
  const signup = mode === 'signup';
  return (
    <div className="grid min-h-full lg:grid-cols-[1.1fr_1fr]">
      <section className="bg-plum flex flex-col justify-between gap-10 p-6 text-white sm:p-12">
        <p className="font-display text-3xl font-extrabold tracking-tight">
          twiggy<span className="text-marigold">.</span>
        </p>
        <div>
          <h1 className="max-w-[14ch] text-4xl leading-[1.05] font-extrabold text-balance sm:text-6xl">
            Say what you’re hungry for.
          </h1>
          <div
            className="mt-8 hidden max-w-md space-y-3 sm:block"
            aria-label="Example conversation"
          >
            <p className="text-plum bg-marigold ml-auto w-fit rounded-2xl rounded-br-sm px-4 py-3 font-medium">
              Something spicy under ₹300, here in 30 minutes. No peanuts.
            </p>
            <p className="bg-plum-2 w-fit rounded-2xl rounded-bl-sm px-4 py-3">
              Genie checks every dish against your diet, allergies and budget, then shows you the
              full bill before ordering.
            </p>
          </div>
        </div>
        <p className="hidden text-sm text-white/70 sm:block">
          Nothing is ordered until you say yes.
        </p>
      </section>
      <section className="grid place-items-center bg-white p-6 sm:p-12">
        <form onSubmit={submit} className="w-full max-w-md space-y-4">
          <h2 className="text-2xl font-bold">{signup ? 'Create your account' : 'Log in'}</h2>
          {error && <Notice>{error}</Notice>}
          {signup && (
            <label className="block text-sm font-medium">
              Name
              <input
                className="field mt-1"
                name="name"
                autoComplete="name"
                required
                maxLength={80}
              />
            </label>
          )}
          <label className="block text-sm font-medium">
            Email
            <input className="field mt-1" name="email" type="email" autoComplete="email" required />
          </label>
          <label className="block text-sm font-medium">
            Password
            <input
              className="field mt-1"
              name="password"
              type="password"
              autoComplete={signup ? 'new-password' : 'current-password'}
              required
              minLength={signup ? 10 : 1}
            />
            {signup && <span className="text-dim font-normal">At least 10 characters</span>}
          </label>
          {signup && (
            <>
              <label className="block text-sm font-medium">
                Delivery address
                <input
                  className="field mt-1"
                  name="address"
                  autoComplete="street-address"
                  required
                  minLength={3}
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-sm font-medium">
                  City
                  <select className="field mt-1" name="city" defaultValue="Bengaluru">
                    {CITIES.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm font-medium">
                  Budget per order (₹)
                  <input
                    className="field mt-1"
                    name="budget"
                    type="number"
                    min={50}
                    max={100000}
                    defaultValue={500}
                    required
                  />
                </label>
              </div>
              <label className="block text-sm font-medium">
                Diet
                <select className="field mt-1" name="diet" defaultValue="veg">
                  {DIETS.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              <AllergenPicker value={allergens} onChange={setAllergens} />
            </>
          )}
          <button className="btn-main w-full" disabled={busy}>
            {signup ? 'Create account' : 'Log in'}
          </button>
          <p className="text-dim text-center text-sm">
            {signup ? 'Already have an account?' : 'New to Twiggy?'}{' '}
            <button
              type="button"
              className="text-ink min-h-11 font-semibold underline"
              onClick={() => (setMode(signup ? 'login' : 'signup'), setError(''))}
            >
              {signup ? 'Log in' : 'Create an account'}
            </button>
          </p>
        </form>
      </section>
    </div>
  );
}

export function AllergenPicker({
  value,
  onChange,
}: {
  value: string[];
  onChange: (v: string[]) => void;
}) {
  const [other, setOther] = useState('');
  const all = [...new Set([...ALLERGENS, ...value])];
  return (
    <fieldset>
      <legend className="text-sm font-medium">Allergies</legend>
      <div className="mt-1 flex flex-wrap gap-2">
        {all.map((a) => (
          <label
            key={a}
            className={`has-focus-visible:outline-marigold flex min-h-9 cursor-pointer items-center rounded-full border px-3 text-sm has-focus-visible:outline-3 ${value.includes(a) ? 'border-chili bg-chili text-white' : 'border-line bg-white'}`}
          >
            <input
              type="checkbox"
              className="sr-only"
              checked={value.includes(a)}
              onChange={(e) =>
                onChange(e.target.checked ? [...value, a] : value.filter((x) => x !== a))
              }
            />
            {a.replace(/_/g, ' ')}
          </label>
        ))}
      </div>
      <div className="mt-2 flex gap-2">
        <input
          className="field"
          aria-label="Another allergy"
          placeholder="Another allergy"
          value={other}
          onChange={(e) => setOther(e.target.value)}
          maxLength={60}
        />
        <button
          type="button"
          className="btn-soft"
          disabled={!other.trim()}
          onClick={() => (
            onChange([...new Set([...value, other.trim().toLowerCase()])]),
            setOther('')
          )}
        >
          Add
        </button>
      </div>
      {value.some((a) => !ALLERGENS.includes(a)) && (
        <p className="text-chili mt-2 text-sm">
          Restaurants don&apos;t report {value.filter((a) => !ALLERGENS.includes(a)).join(', ')}, so
          Genie can&apos;t confirm any dish is free of it and will decline to order.
        </p>
      )}
    </fieldset>
  );
}
