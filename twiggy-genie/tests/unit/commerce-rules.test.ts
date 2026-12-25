import { describe, expect, it } from 'vitest';
import {
  cityCentre,
  etaMinutes,
  haversineKm,
  normalizeCity,
  travelMinutes,
} from '../../src/domain/geo.js';
import { isOpenAt } from '../../src/domain/hours.js';
import { deliveryFeePaise, inr, isHighValue, totals } from '../../src/domain/pricing.js';
import { canTransition, dueSteps, FLOW, type OrderStatus } from '../../src/domain/lifecycle.js';

describe('eta', () => {
  it('is slowest prep plus distance-based travel, and deterministic', () => {
    const km = haversineKm({ lat: 12.9716, lng: 77.5946 }, { lat: 12.9352, lng: 77.6245 });
    expect(km).toBeGreaterThan(5);
    expect(km).toBeLessThan(5.5);
    expect(etaMinutes([10, 25, 15], travelMinutes(km))).toBe(25 + travelMinutes(km));
    expect(travelMinutes(0)).toBe(0);
  });
  it('normalises city aliases', () => {
    expect(normalizeCity(' BANGALORE ')).toBe('Bengaluru');
    expect(normalizeCity('Atlantis')).toBeNull();
    expect(cityCentre('Mumbai')).toBeTruthy();
  });
});

describe('opening hours (IST)', () => {
  const daily = (opens: string, closes: string) =>
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opens, closes }));
  const at = (utc: string) => new Date(utc);
  it('handles same-day and overnight windows', () => {
    expect(isOpenAt(true, daily('10:00', '22:00'), at('2026-01-05T04:30:00Z'))).toBe(true); // 10:00 IST
    expect(isOpenAt(true, daily('10:00', '22:00'), at('2026-01-05T16:30:00Z'))).toBe(false); // 22:00 IST
    expect(isOpenAt(true, daily('18:00', '02:00'), at('2026-01-05T19:30:00Z'))).toBe(true); // 01:00 IST
    expect(isOpenAt(true, daily('18:00', '02:00'), at('2026-01-05T21:00:00Z'))).toBe(false); // 02:30 IST
  });
  it('a closed switch always wins', () => {
    expect(isOpenAt(false, daily('00:00', '23:59'), at('2026-01-05T08:00:00Z'))).toBe(false);
    expect(isOpenAt(true, [], at('2026-01-05T08:00:00Z'))).toBe(true);
  });
});

describe('pricing', () => {
  it('adds fees once and nothing to an empty cart', () => {
    expect(totals([{ unitPrice: 10_000, quantity: 2 }], 1500)).toEqual({
      subtotal: 20_000,
      deliveryFee: 1500,
      serviceFee: 500,
      total: 22_000,
    });
    expect(totals([], 1500).total).toBe(0);
    expect(deliveryFeePaise(0, 9)).toBe(0);
    expect(deliveryFeePaise(null, 9)).toBe(4000);
  });
  it('treats exactly INR 2,000 as normal and anything above as high value', () => {
    expect(isHighValue(200_000)).toBe(false);
    expect(isHighValue(200_001)).toBe(true);
    expect(inr(123_450)).toBe('₹1,234.50');
  });
});

describe('order lifecycle', () => {
  const all: OrderStatus[] = [...FLOW, 'CANCELLED'];
  it('allows only the documented transitions', () => {
    const allowed = all.flatMap((a) =>
      all.filter((b) => canTransition(a, b)).map((b) => `${a}>${b}`),
    );
    expect(allowed).toEqual([
      'PLACED>ACCEPTED',
      'PLACED>CANCELLED',
      'ACCEPTED>PREPARING',
      'ACCEPTED>CANCELLED',
      'PREPARING>OUT_FOR_DELIVERY',
      'OUT_FOR_DELIVERY>DELIVERED',
    ]);
  });
  it('catches up on every step missed during downtime', () => {
    const t0 = new Date('2026-01-01T00:00:00Z');
    const o = {
      status: 'PLACED' as const,
      nextTransitionAt: new Date(t0.getTime() + 60_000),
      prep: 20,
      travel: 10,
    };
    expect(dueSteps(o, t0, 1).steps).toEqual([]);
    const { steps, nextAt } = dueSteps(o, new Date(t0.getTime() + 86_400_000), 1);
    expect(steps.map((s) => s.status)).toEqual([
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);
    expect(steps.at(-1)!.at.getTime() - t0.getTime()).toBe(30 * 60_000);
    expect(nextAt).toBeNull();
  });
});
