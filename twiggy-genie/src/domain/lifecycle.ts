export const FLOW = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type OrderStatus = (typeof FLOW)[number] | 'CANCELLED';

/** Free cancellation ends once the kitchen starts cooking. */
export const CANCELLABLE: readonly OrderStatus[] = ['PLACED', 'ACCEPTED'];

export function nextStatus(s: OrderStatus): OrderStatus | null {
  const i = (FLOW as readonly string[]).indexOf(s);
  return i < 0 ? null : (FLOW[i + 1] ?? null);
}
export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return to === 'CANCELLED' ? CANCELLABLE.includes(from) : nextStatus(from) === to;
}

/** Real-world minutes an order spends in each status, before the simulation speed-up. */
export function minutesIn(s: OrderStatus, prep: number, travel: number): number | null {
  switch (s) {
    case 'PLACED':
      return 1;
    case 'ACCEPTED':
      return 1;
    case 'PREPARING':
      return Math.max(1, prep - 2);
    case 'OUT_FOR_DELIVERY':
      return Math.max(1, travel);
    default:
      return null;
  }
}

export interface Step {
  status: OrderStatus;
  at: Date;
}
/**
 * Every transition that is due by `now`, plus when the following one is due.
 * Pure function of stored timestamps, so a restart or a sleeping host loses nothing.
 */
export function dueSteps(
  o: { status: OrderStatus; nextTransitionAt: Date | null; prep: number; travel: number },
  now: Date,
  speed: number,
): { steps: Step[]; nextAt: Date | null } {
  const steps: Step[] = [];
  let status = o.status;
  let nextAt = o.nextTransitionAt;
  while (nextAt && nextAt <= now) {
    const to = nextStatus(status);
    if (!to) return { steps, nextAt: null };
    steps.push({ status: to, at: nextAt });
    status = to;
    const mins = minutesIn(to, o.prep, o.travel);
    nextAt = mins === null ? null : new Date(nextAt.getTime() + (mins * 60_000) / speed);
  }
  return { steps, nextAt };
}
