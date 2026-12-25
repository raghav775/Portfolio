import { Fragment, type ReactNode } from 'react';

/** The square-and-dot mark printed on Indian food packaging, with a text alternative. */
export function DietMark({ diet }: { diet: string }) {
  const [color, label] =
    diet === 'veg'
      ? ['text-veg', 'Vegetarian']
      : diet === 'egg'
        ? ['text-egg', 'Contains egg']
        : diet === 'nonveg'
          ? ['text-meat', 'Non-vegetarian']
          : ['text-dim', 'Diet not verified'];
  return (
    <svg
      viewBox="0 0 16 16"
      className={`${color} inline-block size-4 shrink-0`}
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      <rect
        x="1"
        y="1"
        width="14"
        height="14"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      {diet === 'nonveg' ? (
        <path d="M8 4l4 7.5H4z" fill="currentColor" />
      ) : (
        <circle cx="8" cy="8" r="3.6" fill="currentColor" />
      )}
    </svg>
  );
}

export function Spice({ level }: { level: number | null }) {
  if (level === null) return null;
  return (
    <span className="text-dim inline-flex items-center gap-1 text-sm">
      <span aria-hidden className="inline-flex gap-0.5">
        {[1, 2, 3, 4, 5].map((i) => (
          <span
            key={i}
            className={`h-2.5 w-1 rounded-full ${i <= level ? 'bg-chili' : 'bg-line'}`}
          />
        ))}
      </span>
      <span className="sr-only">Spice </span>
      {level}/5
    </span>
  );
}

/** Bold and lists only. Text is rendered as React nodes, so markup in it is never executed. */
export function RichText({ text }: { text: string }) {
  const bold = (line: string): ReactNode[] =>
    line
      .split(/\*\*(.+?)\*\*/g)
      .map((part, i) =>
        i % 2 ? <strong key={i}>{part}</strong> : <Fragment key={i}>{part}</Fragment>,
      );
  return (
    <>
      {text
        .split(/\n{2,}/)
        .filter((b) => b.trim())
        .map((block, i) => (
          <p key={i} className="whitespace-pre-line [&+p]:mt-3">
            {bold(block.trim())}
          </p>
        ))}
    </>
  );
}

export function Notice({ children, tone = 'bad' }: { children: ReactNode; tone?: 'bad' | 'good' }) {
  return (
    <div
      role={tone === 'bad' ? 'alert' : 'status'}
      className={`rounded-xl px-3 py-2 text-sm ${tone === 'bad' ? 'bg-chili/10 text-[#8f220b]' : 'bg-veg/10 text-[#0b5c2a]'}`}
    >
      {children}
    </div>
  );
}

export function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div
      className={`flex justify-between gap-4 ${strong ? 'text-lg font-bold' : 'text-dim text-sm'}`}
    >
      <dt>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}
export const pretty = (s: string) => s.replace(/_/g, ' ');
