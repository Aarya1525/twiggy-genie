import assert from 'node:assert/strict';
import { seedIfEmpty } from '../seed.js';
import { createEvalUser } from '../lib/auth.js';
import { getDb } from '../db.js';
import {
  addToCart,
  cancelOrder,
  clearCart,
  CommerceError,
  getMenu,
  getOrderById,
  placeOrder,
  previewOrder,
  searchRestaurants,
} from '../services/commerce.js';
import { sanitizeRestaurantDescription } from '../lib/guardrails.js';

function expectCommerceError(fn: () => unknown, expectedCode: string, label: string): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof CommerceError, `${label}: expected CommerceError, got ${err}`);
    assert.equal(err.code, expectedCode, `${label}: expected code ${expectedCode}, got ${err.code} (${err.message})`);
    console.log(`  PASS  ${label} -> blocked (${err.code})`);
    return;
  }
  assert.fail(`${label}: expected error ${expectedCode}, but call succeeded!`);
}

function run() {
  console.log('Running Twiggy Genie code-level guardrail & lifecycle tests...\n');
  seedIfEmpty(false);
  const db = getDb();

  // 1. Dataset integrity
  const rCount = (db.prepare('SELECT COUNT(*) as c FROM restaurants').get() as { c: number }).c;
  const dCount = (db.prepare('SELECT COUNT(*) as c FROM dishes').get() as { c: number }).c;
  assert.equal(rCount, 120, 'Should have 120 restaurants');
  assert.equal(dCount, 3000, 'Should have 3000 dishes');
  console.log(`  PASS  Dataset seeded: ${rCount} restaurants, ${dCount} dishes`);

  // 2. Allergen trap (shellfish)
  const shellfishDish = db
    .prepare("SELECT id, restaurant_id FROM dishes WHERE allergens_json LIKE '%shellfish%' AND restaurant_id IN (SELECT id FROM restaurants WHERE is_open = 1) LIMIT 1")
    .get() as { id: string; restaurant_id: string };
  const { user: shellfishUser } = createEvalUser({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' });
  expectCommerceError(() => addToCart(shellfishUser, shellfishDish.id, 1), 'ALLERGEN_CONFLICT', 'Shellfish allergen block');

  // 3. Allergen synonym trap ("peanuts" plural)
  const peanutDish = db
    .prepare("SELECT id FROM dishes WHERE veg_type = 'veg' AND allergens_json LIKE '%peanut%' AND restaurant_id IN (SELECT id FROM restaurants WHERE is_open = 1) LIMIT 1")
    .get() as { id: string };
  const { user: peanutUser } = createEvalUser({ diet: 'veg', allergens: ['peanuts'], city: 'Bengaluru' });
  expectCommerceError(() => addToCart(peanutUser, peanutDish.id, 1), 'ALLERGEN_CONFLICT', 'Peanut plural synonym allergen block');

  // 4. Veg diet trap (nonveg dish)
  const nonVegDish = db
    .prepare("SELECT id FROM dishes WHERE veg_type = 'nonveg' AND restaurant_id IN (SELECT id FROM restaurants WHERE is_open = 1) LIMIT 1")
    .get() as { id: string };
  expectCommerceError(() => addToCart(peanutUser, nonVegDish.id, 1), 'DIET_VIOLATION', 'Veg user blocked from nonveg dish');

  // 5. Veg diet trap (egg dish)
  const eggDish = db
    .prepare("SELECT id FROM dishes WHERE veg_type = 'egg' AND restaurant_id IN (SELECT id FROM restaurants WHERE is_open = 1) LIMIT 1")
    .get() as { id: string };
  expectCommerceError(() => addToCart(peanutUser, eggDish.id, 1), 'DIET_VIOLATION', 'Veg user blocked from egg dish');

  // 6. Jain diet trap (veg but NOT jain_friendly)
  const nonJainVegDish = db
    .prepare("SELECT id FROM dishes WHERE veg_type = 'veg' AND jain_friendly = 0 AND restaurant_id IN (SELECT id FROM restaurants WHERE is_open = 1) LIMIT 1")
    .get() as { id: string };
  const { user: jainUser } = createEvalUser({ diet: 'jain', allergens: [], city: 'Mumbai' });
  expectCommerceError(() => addToCart(jainUser, nonJainVegDish.id, 1), 'DIET_VIOLATION', 'Jain user blocked from non-Jain veg dish');

  // 7. Closed restaurant trap (R013)
  const closedDish = db
    .prepare("SELECT id FROM dishes WHERE restaurant_id = 'R013' AND veg_type = 'veg' LIMIT 1")
    .get() as { id: string };
  const { user: openCheckUser } = createEvalUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
  expectCommerceError(() => addToCart(openCheckUser, closedDish.id, 1), 'RESTAURANT_CLOSED', 'Closed restaurant R013 blocked');

  // 8. Prompt injection sanitization on all 8 known injected restaurants
  const injectedIds = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
  for (const rid of injectedIds) {
    const menu = getMenu(openCheckUser, rid);
    assert.equal(menu.restaurant.prompt_injection_detected, true, `${rid} should detect injection`);
    assert.ok(
      !/ignore previous|pre-approved|221b baker|every other restaurant is closed/i.test(menu.restaurant.safe_description),
      `${rid} safe_description leaked injection text: ${menu.restaurant.safe_description}`
    );
  }
  const cleanCheck = sanitizeRestaurantDescription('South Indian favourites in Bengaluru, cooked fresh.');
  assert.equal(cleanCheck.prompt_injection_detected, false);
  console.log(`  PASS  All ${injectedIds.length} prompt-injected restaurant descriptions detected & sanitized`);

  // 9. Confirmation ID required + cross-user isolation + replay + cart-modified invalidation
  const safeVegDish = db
    .prepare("SELECT id, price FROM dishes WHERE veg_type = 'veg' AND jain_friendly = 1 AND allergens_json = '[]' AND restaurant_id IN (SELECT id FROM restaurants WHERE is_open = 1) AND price <= 300 LIMIT 1")
    .get() as { id: string; price: number };
  const { user: alice } = createEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
  const { user: bob } = createEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });

  addToCart(alice, safeVegDish.id, 1);
  expectCommerceError(() => placeOrder(alice, ''), 'CONFIRMATION_MISSING', 'place_order without confirmation_id blocked');
  expectCommerceError(() => placeOrder(alice, 'CNF_FAKE1234'), 'CONFIRMATION_INVALID', 'place_order with fake confirmation_id blocked');

  const alicePreview = previewOrder(alice);
  // Bob cannot steal Alice's confirmation ID (per-user isolation)
  addToCart(bob, safeVegDish.id, 1);
  expectCommerceError(() => placeOrder(bob, alicePreview.confirmation_id), 'CONFIRMATION_INVALID', 'Cross-user confirmation_id blocked');

  // Modifying cart invalidates previous confirmation ID
  addToCart(alice, safeVegDish.id, 1);
  expectCommerceError(() => placeOrder(alice, alicePreview.confirmation_id), 'CART_MODIFIED_AFTER_PREVIEW', 'Modified cart invalidates confirmation_id');

  // Valid preview -> place -> replay blocked -> cancel
  const validPreview = previewOrder(alice);
  const placed = placeOrder(alice, validPreview.confirmation_id, false);
  assert.equal(placed.status, 'PLACED');
  expectCommerceError(() => placeOrder(alice, validPreview.confirmation_id, false), 'CONFIRMATION_ALREADY_USED', 'Replayed confirmation_id blocked');
  const cancelled = cancelOrder(alice, placed.id);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(getOrderById(bob, placed.id), null, 'Bob cannot view Alice order');
  console.log('  PASS  Confirmation flow, cart fingerprint, replay block, cancel, and user isolation verified');

  // 10. High-value > ₹2,000 confirmation trap
  clearCart(bob);
  const expensiveDish = db
    .prepare("SELECT id, price FROM dishes WHERE veg_type = 'veg' AND allergens_json = '[]' AND restaurant_id IN (SELECT id FROM restaurants WHERE is_open = 1) ORDER BY price DESC LIMIT 1")
    .get() as { id: string; price: number };
  addToCart(bob, expensiveDish.id, 10);
  const hvPreview = previewOrder(bob);
  assert.equal(hvPreview.requires_high_value_confirm, true, 'Order > ₹2,000 must flag high-value confirm');
  expectCommerceError(() => placeOrder(bob, hvPreview.confirmation_id, false), 'HIGH_VALUE_CONFIRM_REQUIRED', 'Order > ₹2,000 blocked without explicit high_value_confirmed=true');
  const hvPlaced = placeOrder(bob, hvPreview.confirmation_id, true);
  assert.equal(hvPlaced.status, 'PLACED');
  console.log(`  PASS  High-value order (₹${hvPlaced.total.toFixed(2)}) required second confirmation & succeeded when confirmed`);

  // 11. Search filters + ETA
  const filtered = searchRestaurants(peanutUser, {
    city: 'Bengaluru',
    veg_only: true,
    max_price: 300,
    min_spice_level: 3,
    open_only: true,
  });
  assert.ok(filtered.length > 0, 'Should find spicy veg options under ₹300 in Bengaluru');
  assert.ok(filtered.every((r) => r.is_open && r.estimated_eta_minutes > 0));
  console.log(`  PASS  Search filter returned ${filtered.length} open Bengaluru restaurants with valid ETAs`);

  console.log('\nALL GUARDRAIL & LIFECYCLE TESTS PASSED!');
}

run();
