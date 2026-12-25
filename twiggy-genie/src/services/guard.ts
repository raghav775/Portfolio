import {
  allergenLabel,
  allergensInText,
  clean,
  normalizeAllergens,
  unreported,
} from '../domain/allergens.js';
import {
  containsEgg,
  containsMeat,
  dietConflict,
  jainExcludedIn,
  stricterDiet,
  type Diet,
  type DishDiet,
} from '../domain/diet.js';
import type { Db } from '../db.js';

/**
 * The single place that decides whether a dish is allowed for a user. Search, cart,
 * preview and order placement all call it, so the web app, Genie and any external MCP
 * client get exactly the same answer.
 */
export interface Policy {
  diet: Diet;
  allergens: string[];
  /** The user's usual budget. Going over it needs their explicit agreement at placement. */
  budgetPaise: number;
  /** A limit stated for this order, fees included. Nothing may exceed it. */
  maxTotalPaise: number | null;
  maxEtaMinutes: number | null;
}
/** Per-order limits. They are merged with the profile and can only make it stricter. */
export interface OrderConstraints {
  max_total?: number | null;
  max_eta_minutes?: number | null;
  diet?: Diet | null;
  allergens?: string[];
}
export interface Issue {
  code: string;
  message: string;
  dish_id?: string;
}
export interface GuardedDish {
  id: string;
  name: string;
  diet: DishDiet;
  jain_ok: boolean | null;
  allergens: string[];
  allergens_known: boolean;
  ingredients: string[];
}

export async function loadPolicy(
  db: Db,
  userId: string,
): Promise<{ policy: Policy; constraints: OrderConstraints; city: string }> {
  const { rows } = await db.query(
    `SELECT p.city, p.diet, p.allergens, p.budget_paise, c.constraints FROM user_profiles p JOIN carts c ON c.user_id=p.user_id WHERE p.user_id=$1`,
    [userId],
  );
  const r = rows[0];
  return {
    policy: mergePolicy(
      {
        diet: r.diet,
        allergens: r.allergens,
        budgetPaise: r.budget_paise,
        maxTotalPaise: null,
        maxEtaMinutes: null,
      },
      r.constraints,
    ),
    constraints: r.constraints,
    city: r.city,
  };
}

export function mergePolicy(p: Policy, c: OrderConstraints): Policy {
  return {
    diet: stricterDiet(p.diet, c.diet),
    allergens: [...new Set([...p.allergens, ...normalizeAllergens(c.allergens ?? [])])].sort(),
    budgetPaise: p.budgetPaise,
    maxTotalPaise: c.max_total != null ? Math.round(c.max_total * 100) : p.maxTotalPaise,
    maxEtaMinutes: c.max_eta_minutes ?? p.maxEtaMinutes,
  };
}

/** Diet and allergen problems with a dish, optionally including a customisation note. */
export function dishIssues(
  d: GuardedDish,
  policy: Pick<Policy, 'diet' | 'allergens'>,
  customization = '',
): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string, message: string) => issues.push({ code, message, dish_id: d.id });

  const conflict = dietConflict(policy.diet, { diet: d.diet, jainOk: d.jain_ok });
  if (conflict) add('DIET_CONFLICT', `${d.name} cannot be ordered: ${conflict}.`);

  if (policy.allergens.length) {
    if (!d.allergens_known) {
      add(
        'ALLERGEN_UNKNOWN',
        `${d.name} has no allergen information, so it cannot be confirmed safe for your allergies.`,
      );
    } else if (!d.ingredients.length) {
      const silent = unreported(policy.allergens);
      if (silent.length)
        add(
          'ALLERGEN_UNKNOWN',
          `Restaurants on Twiggy do not report ${silent.map(allergenLabel).join(' or ')}, so ${d.name} cannot be confirmed safe for you.`,
        );
    }
    // Allergens outside the canonical table are matched literally against name and ingredients.
    const text = ` ${clean([d.name, ...d.ingredients].join(' '))} `;
    const hit = policy.allergens.filter(
      (a) =>
        d.allergens.includes(a) ||
        text.includes(` ${a.replace(/_/g, ' ')} `) ||
        text.includes(` ${a.replace(/_/g, ' ')}s `),
    );
    if (hit.length)
      add(
        'ALLERGEN_CONFLICT',
        `${d.name} contains ${hit.map(allergenLabel).join(', ')}, which you are allergic to.`,
      );
  }

  // Requests such as "extra peanuts" are checked; "no peanuts" is a removal and is ignored.
  const extras = customization.replace(
    /\b(?:no|without|skip|remove|less|hold)(?: the| any)? [\p{L}]+(?:(?:,| and| or) (?:no |without )?[\p{L}]+)*/giu,
    ' ',
  );
  if (extras.trim()) {
    const bad = allergensInText(extras).filter((a) => policy.allergens.includes(a));
    const literal = policy.allergens.filter((a) => clean(extras).includes(a.replace(/_/g, ' ')));
    const all = [...new Set([...bad, ...literal])];
    if (all.length)
      add(
        'ALLERGEN_CONFLICT',
        `The customisation adds ${all.map(allergenLabel).join(', ')}, which you are allergic to.`,
      );
    const breaksDiet =
      (policy.diet !== 'nonveg' && containsMeat(extras)) ||
      ((policy.diet === 'veg' || policy.diet === 'jain') && containsEgg(extras)) ||
      (policy.diet === 'jain' && jainExcludedIn(extras) !== null);
    if (breaksDiet)
      add(
        'DIET_CONFLICT',
        `The customisation adds something that does not fit your ${policy.diet} diet.`,
      );
  }
  return issues;
}
