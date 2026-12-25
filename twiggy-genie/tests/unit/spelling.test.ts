import { describe, expect, it } from 'vitest';
import { closestWord } from '../../src/domain/spelling.js';

const MENU =
  'biryani butter chicken chole curry dosa idli manchurian masala noodles paneer puri'.split(' ');
describe('closestWord', () => {
  it.each([
    ['biriyani', 'biryani'],
    ['panner', 'paneer'],
    ['dossa', 'dosa'],
    ['idly', 'idli'],
    ['manchurain', 'manchurian'],
    ['noodels', 'noodles'],
    ['chickn', 'chicken'],
  ])('reads %s as %s', (typed, meant) => expect(closestWord(typed, MENU)).toBe(meant));
  it.each(['burger', 'pizza', 'pasta', 'curd', 'soda', 'jackfruit', 'cho', ''])(
    'does not turn %j into a different food',
    (typed) => expect(closestWord(typed, MENU)).toBeNull(),
  );
});
