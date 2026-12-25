/** Opening hours are evaluated in India Standard Time, wherever the server runs. */
export interface Hours {
  weekday: number;
  opens: string;
  closes: string;
}

function ist(at: Date): { weekday: number; minutes: number } {
  const t = new Date(at.getTime() + 330 * 60_000);
  return { weekday: t.getUTCDay(), minutes: t.getUTCHours() * 60 + t.getUTCMinutes() };
}
const toMin = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** `isOpen` is the restaurant's own switch and always wins. No hours on file = rely on it alone. */
export function isOpenAt(isOpen: boolean, hours: readonly Hours[], at: Date): boolean {
  if (!isOpen) return false;
  if (hours.length === 0) return true;
  const { weekday, minutes } = ist(at);
  return hours.some((h) => {
    const o = toMin(h.opens);
    const c = toMin(h.closes);
    if (c > o) return h.weekday === weekday && minutes >= o && minutes < c;
    return (
      (h.weekday === weekday && minutes >= o) || (h.weekday === (weekday + 6) % 7 && minutes < c)
    );
  });
}
