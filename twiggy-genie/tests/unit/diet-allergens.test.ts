import { describe, expect, it } from 'vitest';
import {
  containsEgg,
  containsMeat,
  dietConflict,
  jainExcludedIn,
  normalizeDiet,
  stricterDiet,
  DIETS,
} from '../../src/domain/diet.js';
import { allergensInText, normalizeAllergens } from '../../src/domain/allergens.js';

describe('diet rules', () => {
  const dish = (diet: 'veg' | 'egg' | 'nonveg' | 'unknown', jainOk: boolean | null = null) => ({
    diet,
    jainOk,
  });
  it.each([
    ['veg', dish('veg'), true],
    ['veg', dish('egg'), false],
    ['veg', dish('nonveg'), false],
    ['eggetarian', dish('egg'), true],
    ['eggetarian', dish('nonveg'), false],
    ['jain', dish('veg', true), true],
    ['jain', dish('veg', false), false],
    ['jain', dish('egg', true), false],
    ['nonveg', dish('nonveg'), true],
  ] as const)('%s vs %o -> allowed=%s', (user, d, ok) =>
    expect(dietConflict(user, d) === null).toBe(ok),
  );

  it('fails safe when classification or Jain status is unknown', () => {
    for (const d of DIETS.filter((x) => x !== 'nonveg'))
      expect(dietConflict(d, dish('unknown'))).toBeTruthy();
    expect(dietConflict('jain', dish('veg', null))).toBeTruthy();
  });
  it('detects animal ingredients without tripping on plant-based wording', () => {
    expect(containsMeat('Chicken Tikka')).toBe(true);
    expect(containsMeat('fish sauce')).toBe(true);
    expect(containsMeat('Soya keema')).toBe(false);
    expect(containsMeat('hamburger bun')).toBe(false);
    expect(containsEgg('Eggless cake')).toBe(false);
    expect(containsEgg('eggplant')).toBe(false);
    expect(containsEgg('Anda Bhurji')).toBe(true);
  });
  it('detects Jain-excluded roots', () => {
    expect(jainExcludedIn('rice, onion, peas')).toBe('onion');
    expect(jainExcludedIn('prepared with no onion, no garlic')).toBeNull();
    expect(jainExcludedIn('paneer, tomato')).toBeNull();
  });
  it('only ever tightens a diet', () => {
    expect(stricterDiet('veg', 'nonveg')).toBe('veg');
    expect(stricterDiet('nonveg', 'jain')).toBe('jain');
    expect(normalizeDiet('Non-Vegetarian')).toBe('nonveg');
    expect(normalizeDiet('pescatarian-ish')).toBeNull();
  });
});

describe('allergen normalisation', () => {
  it.each([
    [['Peanuts'], ['peanut']],
    [['GROUNDNUT'], ['peanut']],
    [['moongphali'], ['peanut']],
    [['Lactose intolerance'], ['dairy']],
    [['nuts'], ['peanut', 'tree_nut']],
    [['milk, soya'], ['dairy', 'soy']],
    [['tree-nuts'], ['tree_nut']],
    [['Kiwi'], ['kiwi']],
    [['', '  '], []],
  ])('%j -> %j', (raw, want) => expect(normalizeAllergens(raw)).toEqual(want));

  it.each([
    ['Paneer Butter Masala', ['dairy']],
    ['Kaju Katli', ['tree_nut']],
    ['coconut milk', ['coconut']],
    ['almond milk', ['tree_nut']],
    ['peanut butter', ['peanut']],
    ['Butternut soup with nutmeg', []],
    ['mixed nuts', ['peanut', 'tree_nut']],
    ['pine nuts', ['tree_nut']],
    ['seafood stock', ['fish', 'shellfish']],
    ['eggplant', []],
    ['gluten-free bread', ['gluten']],
    ['prawn, sesame oil', ['sesame', 'shellfish']],
  ])('infers from text: %s', (text, want) => expect(allergensInText(text)).toEqual(want));
});
