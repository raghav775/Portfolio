import { expect, it } from 'vitest';
import { mealTime } from '../../src/domain/mealtime.js';

it.each([
  ['2026-01-05T02:30:00Z', 'Monday 08:00 in India', 'breakfast time', 'South Indian'],
  ['2026-01-05T07:30:00Z', 'Monday 13:00 in India', 'lunchtime', null],
  ['2026-01-05T11:30:00Z', 'Monday 17:00 in India', 'snack time', 'Street Food'],
  ['2026-01-05T20:00:00Z', 'Tuesday 01:30 in India', 'dinner time', null],
])('%s is %s', (at, local, name, cuisine) =>
  expect(mealTime(new Date(at))).toEqual({ local, name, cuisine }),
);
