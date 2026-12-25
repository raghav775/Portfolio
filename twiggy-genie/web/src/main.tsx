import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, type Cart, type Profile } from './api';
import { Auth } from './Auth';
import { Browse } from './Browse';
import { CartPanel } from './CartPanel';
import { Chat } from './Chat';
import { Orders } from './Orders';
import { ProfilePage } from './ProfilePage';
import './styles.css';

const TABS = ['Genie', 'Browse', 'Orders', 'Profile'] as const;
export type Tab = (typeof TABS)[number];

function App() {
  const [profile, setProfile] = useState<Profile | null | 'loading' | 'offline'>('loading');
  const [tab, setTab] = useState<Tab>('Genie');
  const [cart, setCart] = useState<Cart | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  /** A message another screen wants Genie to handle, such as "review my order". */
  const [ask, setAsk] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const p = await api<Profile>('GET', '/api/profile');
      setCart(await api<Cart>('GET', '/api/cart'));
      setProfile(p);
    } catch (e) {
      setProfile(e instanceof ApiError && e.status === 401 ? null : 'offline');
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (profile === 'loading')
    return <p className="text-dim grid h-full place-items-center">Loading Twiggy…</p>;
  if (profile === 'offline')
    return (
      <div className="grid h-full place-items-center p-6 text-center">
        <div>
          <p className="mb-4">Twiggy could not be reached.</p>
          <button className="btn-main" onClick={() => void load()}>
            Try again
          </button>
        </div>
      </div>
    );
  if (!profile) return <Auth onDone={() => (setTab('Genie'), void load())} />;

  const count = cart?.items.reduce((n, i) => n + i.quantity, 0) ?? 0;
  const review = () => {
    setCartOpen(false);
    setTab('Genie');
    setAsk('Review my order');
  };
  return (
    <div className="flex h-full flex-col">
      <header className="bg-plum flex items-center gap-2 px-3 text-white sm:px-5">
        <span className="font-display mr-1 py-3 text-xl font-extrabold tracking-tight sm:mr-6 sm:text-2xl">
          twiggy<span className="text-marigold">.</span>
        </span>
        <nav aria-label="Main" className="flex flex-1 overflow-x-auto">
          {TABS.map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              aria-current={tab === t ? 'page' : undefined}
              className={`min-h-12 border-b-3 px-1.5 text-[0.9rem] font-medium sm:px-4 sm:text-base ${tab === t ? 'border-marigold' : 'border-transparent text-white/75 hover:text-white'}`}
            >
              {t}
            </button>
          ))}
        </nav>
        <button
          className="btn bg-marigold text-plum min-h-10 px-3 text-[0.9rem] lg:hidden"
          onClick={() => setCartOpen(true)}
        >
          Cart{count ? ` ${count}` : ''}
        </button>
      </header>
      <div className="flex min-h-0 flex-1">
        <main className="min-w-0 flex-1 overflow-y-auto">
          {/* Chat stays mounted so a reply is not lost when switching tabs. */}
          <div className={tab === 'Genie' ? 'h-full' : 'hidden'}>
            <Chat
              name={profile.name}
              cart={cart}
              onCart={setCart}
              ask={ask}
              onAsked={() => setAsk(null)}
              onTrack={() => setTab('Orders')}
            />
          </div>
          {tab === 'Browse' && <Browse onCart={setCart} />}
          {tab === 'Orders' && <Orders />}
          {tab === 'Profile' && (
            <ProfilePage
              profile={profile}
              onChange={() => void load()}
              onLogout={() => setProfile(null)}
            />
          )}
        </main>
        <CartPanel
          cart={cart}
          onCart={setCart}
          open={cartOpen}
          onClose={() => setCartOpen(false)}
          onReview={review}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
