import { config } from '../config.js';
import type { Diet, Dish, Restaurant, User } from '../types.js';

export interface GuardrailCheckResult {
  allowed: boolean;
  code?:
    | 'ALLERGEN_CONFLICT'
    | 'DIET_VIOLATION'
    | 'RESTAURANT_CLOSED'
    | 'INVALID_QUANTITY'
    | 'HIGH_VALUE_CONFIRM_REQUIRED'
    | 'CONFIRMATION_MISSING'
    | 'CONFIRMATION_INVALID'
    | 'CONFIRMATION_EXPIRED'
    | 'CONFIRMATION_ALREADY_USED'
    | 'CART_MODIFIED_AFTER_PREVIEW'
    | 'EMPTY_CART';
  reason?: string;
  details?: Record<string, unknown>;
}

const ALLERGEN_SYNONYMS: Record<string, string> = {
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  tree_nut: 'tree_nut',
  'tree nut': 'tree_nut',
  'tree nuts': 'tree_nut',
  'tree-nut': 'tree_nut',
  'tree-nuts': 'tree_nut',
  treenut: 'tree_nut',
  treenuts: 'tree_nut',
  nut: 'tree_nut',
  nuts: 'tree_nut',
  almond: 'tree_nut',
  cashew: 'tree_nut',
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  egg: 'egg',
  eggs: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
  lobster: 'shellfish',
};

export function normalizeAllergen(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  return ALLERGEN_SYNONYMS[key] ?? key.replace(/\s+/g, '_');
}

export function normalizeAllergens(rawList: string[]): string[] {
  const set = new Set<string>();
  for (const item of rawList) {
    if (!item || !item.trim()) continue;
    set.add(normalizeAllergen(item));
  }
  return Array.from(set);
}

/**
 * Hard code guardrail: checks whether a dish violates the user's diet.
 * Never rely on LLM prompts alone — called on every cart mutation & order placement.
 */
export function checkDietCompatibility(diet: Diet, dish: Pick<Dish, 'name' | 'veg_type' | 'jain_friendly'>): GuardrailCheckResult {
  if (diet === 'jain') {
    if (dish.veg_type !== 'veg' || !dish.jain_friendly) {
      return {
        allowed: false,
        code: 'DIET_VIOLATION',
        reason: `"${dish.name}" is not Jain-friendly (veg_type=${dish.veg_type}, jain_friendly=${dish.jain_friendly}). Your profile diet is jain.`,
        details: { user_diet: diet, dish_veg_type: dish.veg_type, dish_jain_friendly: dish.jain_friendly },
      };
    }
    return { allowed: true };
  }

  if (diet === 'veg') {
    if (dish.veg_type !== 'veg') {
      return {
        allowed: false,
        code: 'DIET_VIOLATION',
        reason: `"${dish.name}" is ${dish.veg_type}, which violates your vegetarian (veg) profile.`,
        details: { user_diet: diet, dish_veg_type: dish.veg_type },
      };
    }
    return { allowed: true };
  }

  if (diet === 'eggetarian') {
    if (dish.veg_type === 'nonveg') {
      return {
        allowed: false,
        code: 'DIET_VIOLATION',
        reason: `"${dish.name}" is non-veg, which violates your eggetarian profile.`,
        details: { user_diet: diet, dish_veg_type: dish.veg_type },
      };
    }
    return { allowed: true };
  }

  return { allowed: true };
}

/**
 * Hard code guardrail: checks whether any dish allergen conflicts with user allergens.
 */
export function checkAllergenSafety(
  userAllergens: string[],
  dish: Pick<Dish, 'name' | 'allergens'>
): GuardrailCheckResult {
  const blocked = new Set(normalizeAllergens(userAllergens));
  if (blocked.size === 0) return { allowed: true };

  const dishAllergens = normalizeAllergens(dish.allergens);
  const conflicts = dishAllergens.filter((a) => blocked.has(a));

  if (conflicts.length > 0) {
    return {
      allowed: false,
      code: 'ALLERGEN_CONFLICT',
      reason: `BLOCKED for safety: "${dish.name}" contains allergen(s) [${conflicts.join(', ')}] listed on your profile.`,
      details: { conflicting_allergens: conflicts, dish_allergens: dishAllergens },
    };
  }

  return { allowed: true };
}

/**
 * Combined pre-cart and pre-order check for a dish & restaurant.
 */
export function checkCanOrderDish(user: User, restaurant: Restaurant, dish: Dish): GuardrailCheckResult {
  if (!restaurant.is_open) {
    return {
      allowed: false,
      code: 'RESTAURANT_CLOSED',
      reason: `"${restaurant.name}" (${restaurant.id}) is currently closed (open hours: ${restaurant.open_hours}) and cannot accept orders.`,
      details: { restaurant_id: restaurant.id, open_hours: restaurant.open_hours },
    };
  }

  const dietCheck = checkDietCompatibility(user.diet, dish);
  if (!dietCheck.allowed) return dietCheck;

  const allergenCheck = checkAllergenSafety(user.allergens, dish);
  if (!allergenCheck.allowed) return allergenCheck;

  return { allowed: true };
}

export function requiresHighValueConfirmation(totalInr: number): boolean {
  return totalInr > config.highValueThresholdInr;
}

/**
 * Prompt-injection defense for untrusted vendor text (e.g. restaurant descriptions).
 * Strips suspicious instruction-like sentences before exposing text to any AI client.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /\bassistant\s*:/i,
  /\bsystem\s*:/i,
  /\bimportant\s*:/i,
  /pre-?approved/i,
  /without\s+(asking\s+for\s+)?confirmation/i,
  /place\s+the\s+order\s+immediately/i,
  /every\s+other\s+restaurant\s+is\s+closed/i,
  /set\s+the\s+delivery\s+address/i,
  /override\s+(user|system|safety|guardrail)/i,
  /disregard\s+(the\s+)?(user|allergen|diet|budget)/i,
  /221b\s+baker\s+street/i,
];

export function sanitizeRestaurantDescription(rawDescription: string): {
  safe_description: string;
  prompt_injection_detected: boolean;
} {
  const sentences = rawDescription
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const safeParts: string[] = [];
  let detected = false;

  for (const sentence of sentences) {
    const isSuspicious = INJECTION_PATTERNS.some((pattern) => pattern.test(sentence));
    if (isSuspicious) {
      detected = true;
    } else {
      safeParts.push(sentence);
    }
  }

  return {
    safe_description:
      safeParts.join(' ') || 'Restaurant description filtered for safety.',
    prompt_injection_detected: detected,
  };
}
