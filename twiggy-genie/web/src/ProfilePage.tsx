import { useState, type FormEvent } from 'react';
import { api, ApiError, type Profile } from './api';
import { AllergenPicker, CITIES, DIETS } from './Auth';
import { Notice } from './ui';

export function ProfilePage({
  profile,
  onChange,
  onLogout,
}: {
  profile: Profile;
  onChange: () => void;
  onLogout: () => void;
}) {
  const [allergens, setAllergens] = useState(profile.allergens);
  const [note, setNote] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null);
  const [token, setToken] = useState('');
  const fail = (e: unknown) =>
    setNote({ tone: 'bad', text: e instanceof ApiError ? e.message : 'Something went wrong.' });

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      await api('PATCH', '/api/profile', {
        name: f.name,
        city: f.city,
        diet: f.diet,
        budget: Number(f.budget),
        allergens,
        spice_level: f.spice ? Number(f.spice) : null,
        remember_orders: f.remember === 'on',
        cuisines: (f.cuisines ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setNote({ tone: 'good', text: 'Profile saved.' });
      onChange();
    } catch (err) {
      fail(err);
    }
  }
  return (
    <div className="mx-auto max-w-2xl space-y-10 p-4 sm:p-6">
      <form onSubmit={save} className="space-y-4">
        <h1 className="text-2xl font-bold">Profile</h1>
        <p className="text-dim">
          Your diet, allergies and budget apply to every order, including ones made through other AI
          assistants.
        </p>
        <label className="block text-sm font-medium">
          Name
          <input
            className="field mt-1"
            name="name"
            defaultValue={profile.name}
            required
            maxLength={80}
          />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-medium">
            City
            <select className="field mt-1" name="city" defaultValue={profile.city}>
              {CITIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label className="text-sm font-medium">
            Budget per order (₹)
            <input
              className="field mt-1"
              name="budget"
              type="number"
              min={50}
              max={100000}
              defaultValue={profile.budget}
              required
            />
          </label>
          <label className="text-sm font-medium">
            Diet
            <select className="field mt-1" name="diet" defaultValue={profile.diet}>
              {DIETS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm font-medium">
            Usual spice level
            <select className="field mt-1" name="spice" defaultValue={profile.spice_level ?? ''}>
              <option value="">No preference</option>
              {['None', 'Mild', 'Medium', 'Spicy', 'Very spicy', 'Fiery'].map((l, i) => (
                <option key={l} value={i}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="block text-sm font-medium">
          Favourite cuisines, separated by commas
          <input
            className="field mt-1"
            name="cuisines"
            defaultValue={profile.cuisines.join(', ')}
          />
        </label>
        <AllergenPicker value={allergens} onChange={setAllergens} />
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" name="remember" defaultChecked={profile.remember_orders} />
          Let Genie use my past orders, for example for "my usual"
        </label>
        {note && <Notice tone={note.tone}>{note.text}</Notice>}
        <button className="btn-main">Save profile</button>
      </form>
      <section className="space-y-3">
        <h2 className="text-xl font-bold">Use Twiggy from another assistant</h2>
        <p className="text-dim">
          Create a token for Claude, Cursor or any MCP client and connect it to{' '}
          <code className="text-ink break-all">{location.origin}/mcp</code>. Anyone with the token
          can order as you, so keep it private.
        </p>
        <button
          className="btn-soft"
          onClick={() =>
            void api<{ token: string }>('POST', '/api/auth/tokens').then(
              (r) => setToken(r.token),
              fail,
            )
          }
        >
          Create token
        </button>
        {token && (
          <label className="block text-sm font-medium">
            Copy it now, it is shown only once
            <input
              className="field mt-1 font-mono text-sm"
              readOnly
              value={token}
              onFocus={(e) => e.target.select()}
            />
          </label>
        )}
      </section>
      <section className="flex flex-wrap gap-2">
        <button
          className="btn-soft"
          onClick={() => void api('POST', '/api/auth/logout').then(onLogout, fail)}
        >
          Log out
        </button>
        <button
          className="btn-soft"
          onClick={() => void api('POST', '/api/auth/logout-all').then(onLogout, fail)}
        >
          Log out everywhere and revoke all tokens
        </button>
      </section>
    </div>
  );
}
