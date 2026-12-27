import crypto from 'node:crypto';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { estimateEtaMinutes, haversineKm, normalizeCityName } from '../lib/geo.js';
import {
  checkAllergenSafety,
  checkCanOrderDish,
  checkDietCompatibility,
  requiresHighValueConfirmation,
  sanitizeRestaurantDescription,
} from '../lib/guardrails.js';
import {
  ORDER_LIFECYCLE,
  type CartItemDetail,
  type CartView,
  type Dish,
  type OrderConfirmation,
  type OrderRecord,
  type OrderStatus,
  type Restaurant,
  type RestaurantWithEta,
  type User,
} from '../types.js';

export class CommerceError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(message: string, code = 'COMMERCE_ERROR', statusCode = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CommerceError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function rowToRestaurant(row: Record<string, unknown>): Restaurant {
  return {
    id: String(row.id),
    name: String(row.name),
    city: String(row.city),
    cuisine: String(row.cuisine),
    description: String(row.description),
    lat: Number(row.lat),
    lng: Number(row.lng),
    rating: Number(row.rating),
    open_hours: String(row.open_hours),
    is_open: Number(row.is_open) === 1,
    price_band: Number(row.price_band),
  };
}

function rowToDish(row: Record<string, unknown>): Dish {
  let allergens: string[] = [];
  try {
    const parsed = JSON.parse(String(row.allergens_json ?? '[]'));
    if (Array.isArray(parsed)) allergens = parsed.map(String);
  } catch {
    allergens = [];
  }
  return {
    id: String(row.id),
    restaurant_id: String(row.restaurant_id),
    name: String(row.name),
    veg_type: String(row.veg_type) as Dish['veg_type'],
    jain_friendly: Number(row.jain_friendly) === 1,
    spice_level: Number(row.spice_level),
    allergens,
    price: Number(row.price),
    prep_minutes: Number(row.prep_minutes),
    rating: Number(row.rating),
  };
}

function decorateRestaurant(r: Restaurant, user: User, avgPrepMinutes = 16): RestaurantWithEta {
  const distanceKm = haversineKm(user.lat, user.lng, r.lat, r.lng);
  const eta = estimateEtaMinutes(avgPrepMinutes, distanceKm);
  const sanitized = sanitizeRestaurantDescription(r.description);
  return {
    ...r,
    description: sanitized.safe_description,
    safe_description: sanitized.safe_description,
    prompt_injection_detected: sanitized.prompt_injection_detected,
    distance_km: distanceKm,
    estimated_eta_minutes: eta,
  };
}

export function getRestaurantById(restaurantId: string): Restaurant | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(restaurantId.trim().toUpperCase()) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRestaurant(row) : null;
}

export function getDishById(dishId: string): Dish | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId.trim().toUpperCase()) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToDish(row) : null;
}

export interface SearchRestaurantsInput {
  query?: string;
  city?: string;
  cuisine?: string;
  veg_only?: boolean;
  jain_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice_level?: number;
  max_spice_level?: number;
  open_only?: boolean;
  limit?: number;
}

export function searchRestaurants(user: User, input: SearchRestaurantsInput = {}): RestaurantWithEta[] {
  const db = getDb();
  const targetCity = input.city ? normalizeCityName(input.city) : user.city;

  const conditions: string[] = ['LOWER(r.city) = LOWER(?)'];
  const params: Array<string | number> = [targetCity];

  if (input.cuisine?.trim()) {
    conditions.push('LOWER(r.cuisine) LIKE LOWER(?)');
    params.push(`%${input.cuisine.trim()}%`);
  }

  if (input.min_rating !== undefined) {
    conditions.push('r.rating >= ?');
    params.push(input.min_rating);
  }

  if (input.open_only) {
    conditions.push('r.is_open = 1');
  }

  if (input.query?.trim()) {
    const q = `%${input.query.trim()}%`;
    conditions.push(
      '(LOWER(r.name) LIKE LOWER(?) OR LOWER(r.cuisine) LIKE LOWER(?) OR EXISTS (SELECT 1 FROM dishes d2 WHERE d2.restaurant_id = r.id AND LOWER(d2.name) LIKE LOWER(?)))'
    );
    params.push(q, q, q);
  }

  const sql = `
    SELECT r.*,
      COALESCE((SELECT MIN(d.prep_minutes) FROM dishes d WHERE d.restaurant_id = r.id), 16) as min_prep
    FROM restaurants r
    WHERE ${conditions.join(' AND ')}
    ORDER BY r.is_open DESC, r.rating DESC
  `;

  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

  const dishFilterStmt = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ?');

  const results: Array<RestaurantWithEta & { matching_dish_count: number }> = [];

  for (const row of rows) {
    const restaurant = rowToRestaurant(row);
    const allDishes = (dishFilterStmt.all(restaurant.id) as Array<Record<string, unknown>>).map(rowToDish);

    const matchingDishes = allDishes.filter((d) => {
      if (input.veg_only && d.veg_type !== 'veg') return false;
      if (input.jain_only && !(d.veg_type === 'veg' && d.jain_friendly)) return false;
      if (!checkDietCompatibility(user.diet, d).allowed) return false;
      if (!checkAllergenSafety(user.allergens, d).allowed) return false;
      if (input.max_price !== undefined && d.price > input.max_price) return false;
      if (input.min_spice_level !== undefined && d.spice_level < input.min_spice_level) return false;
      if (input.max_spice_level !== undefined && d.spice_level > input.max_spice_level) return false;
      if (input.query?.trim()) {
        const qLower = input.query.trim().toLowerCase();
        const matchesRest =
          restaurant.name.toLowerCase().includes(qLower) ||
          restaurant.cuisine.toLowerCase().includes(qLower);
        if (!matchesRest && !d.name.toLowerCase().includes(qLower)) return false;
      }
      return true;
    });

    // When filtering on dish-level attributes, require at least one safe matching dish
    const hasDishConstraint =
      Boolean(input.veg_only) ||
      Boolean(input.jain_only) ||
      input.max_price !== undefined ||
      input.min_spice_level !== undefined ||
      input.max_spice_level !== undefined;

    if (hasDishConstraint && matchingDishes.length === 0) continue;

    const minPrep =
      matchingDishes.length > 0
        ? Math.min(...matchingDishes.map((d) => d.prep_minutes))
        : Number(row.min_prep ?? 16);

    const decorated = decorateRestaurant(restaurant, user, minPrep);

    if (input.max_eta_minutes !== undefined && decorated.estimated_eta_minutes > input.max_eta_minutes) {
      continue;
    }

    results.push({ ...decorated, matching_dish_count: matchingDishes.length });
  }

  results.sort((a, b) => {
    if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
    if (b.rating !== a.rating) return b.rating - a.rating;
    return a.estimated_eta_minutes - b.estimated_eta_minutes;
  });

  const limit = Math.min(Math.max(input.limit ?? 15, 1), 50);
  return results.slice(0, limit);
}

export interface GetMenuOptions {
  safe_only?: boolean;
  max_price?: number;
  min_spice_level?: number;
  max_spice_level?: number;
  veg_only?: boolean;
  jain_only?: boolean;
  query?: string;
}

export function getMenu(user: User, restaurantId: string, options: GetMenuOptions = {}) {
  const restaurant = getRestaurantById(restaurantId);
  if (!restaurant) {
    throw new CommerceError(`Restaurant "${restaurantId}" not found.`, 'NOT_FOUND', 404);
  }

  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC')
    .all(restaurant.id) as Array<Record<string, unknown>>;

  const distanceKm = haversineKm(user.lat, user.lng, restaurant.lat, restaurant.lng);
  const decoratedRestaurant = decorateRestaurant(
    restaurant,
    user,
    rows.length > 0 ? Math.min(...rows.map((r) => Number(r.prep_minutes))) : 16
  );

  const dishes = rows.map(rowToDish).map((d) => {
    const dietCheck = checkDietCompatibility(user.diet, d);
    const allergenCheck = checkAllergenSafety(user.allergens, d);
    const safeForUser = dietCheck.allowed && allergenCheck.allowed;
    return {
      ...d,
      estimated_eta_minutes: estimateEtaMinutes(d.prep_minutes, distanceKm),
      safe_for_user: safeForUser,
      blocked_reason: safeForUser ? null : (dietCheck.reason ?? allergenCheck.reason ?? null),
    };
  });

  const filtered = dishes.filter((d) => {
    if (options.safe_only && !d.safe_for_user) return false;
    if (options.veg_only && d.veg_type !== 'veg') return false;
    if (options.jain_only && !(d.veg_type === 'veg' && d.jain_friendly)) return false;
    if (options.max_price !== undefined && d.price > options.max_price) return false;
    if (options.min_spice_level !== undefined && d.spice_level < options.min_spice_level) return false;
    if (options.max_spice_level !== undefined && d.spice_level > options.max_spice_level) return false;
    if (options.query?.trim() && !d.name.toLowerCase().includes(options.query.trim().toLowerCase())) {
      return false;
    }
    return true;
  });

  return {
    restaurant: decoratedRestaurant,
    user_diet: user.diet,
    user_allergens: user.allergens,
    total_dishes: dishes.length,
    returned_dishes: filtered.length,
    dishes: filtered,
  };
}

export function buildCartView(user: User): CartView {
  const db = getDb();
  const rows = db
    .prepare(
      `
      SELECT
        c.id as cart_item_id,
        c.quantity,
        d.*,
        r.name as restaurant_name,
        r.lat as rest_lat,
        r.lng as rest_lng
      FROM cart_items c
      JOIN dishes d ON d.id = c.dish_id
      JOIN restaurants r ON r.id = d.restaurant_id
      WHERE c.user_id = ?
      ORDER BY c.added_at ASC
    `
    )
    .all(user.id) as Array<Record<string, unknown>>;

  const items: CartItemDetail[] = rows.map((row) => {
    const d = rowToDish(row);
    const qty = Number(row.quantity);
    return {
      id: String(row.cart_item_id),
      dish_id: d.id,
      dish_name: d.name,
      restaurant_id: d.restaurant_id,
      restaurant_name: String(row.restaurant_name),
      quantity: qty,
      unit_price: d.price,
      line_total: Math.round(d.price * qty * 100) / 100,
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level,
      allergens: d.allergens,
      prep_minutes: d.prep_minutes,
    };
  });

  const subtotal = Math.round(items.reduce((sum, it) => sum + it.line_total, 0) * 100) / 100;
  const deliveryFee = items.length > 0 ? config.deliveryFeeInr : 0;
  const taxes = Math.round(subtotal * config.gstRate * 100) / 100;
  const total = Math.round((subtotal + deliveryFee + taxes) * 100) / 100;
  const restaurantIds = Array.from(new Set(items.map((i) => i.restaurant_id)));

  let estimatedEta: number | null = null;
  if (rows.length > 0) {
    estimatedEta = Math.max(
      ...rows.map((row) => {
        const dist = haversineKm(user.lat, user.lng, Number(row.rest_lat), Number(row.rest_lng));
        return estimateEtaMinutes(Number(row.prep_minutes), dist);
      })
    );
  }

  return {
    user_id: user.id,
    items,
    subtotal,
    delivery_fee: deliveryFee,
    taxes,
    total,
    item_count: items.reduce((sum, it) => sum + it.quantity, 0),
    restaurant_ids: restaurantIds,
    estimated_eta_minutes: estimatedEta,
    requires_high_value_confirm: requiresHighValueConfirmation(total),
  };
}

function computeCartFingerprint(items: CartItemDetail[]): string {
  const canonical = items
    .map((it) => `${it.dish_id}:${it.quantity}`)
    .sort()
    .join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export function addToCart(user: User, dishId: string, quantity = 1): CartView {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
    throw new CommerceError('Quantity must be an integer between 1 and 50.', 'INVALID_QUANTITY', 400);
  }

  const dish = getDishById(dishId);
  if (!dish) {
    throw new CommerceError(`Dish "${dishId}" not found.`, 'NOT_FOUND', 404);
  }

  const restaurant = getRestaurantById(dish.restaurant_id);
  if (!restaurant) {
    throw new CommerceError(`Restaurant "${dish.restaurant_id}" not found.`, 'NOT_FOUND', 404);
  }

  // HARD GUARDRAIL IN CODE: closed restaurant, diet, and allergen checks
  const check = checkCanOrderDish(user, restaurant, dish);
  if (!check.allowed) {
    throw new CommerceError(check.reason ?? 'Item cannot be added to cart.', check.code ?? 'GUARDRAIL_BLOCKED', 422, check.details);
  }

  const db = getDb();
  const existing = db
    .prepare('SELECT id, quantity FROM cart_items WHERE user_id = ? AND dish_id = ?')
    .get(user.id, dish.id) as { id: string; quantity: number } | undefined;

  if (existing) {
    const newQty = Math.min(50, existing.quantity + quantity);
    db.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?').run(newQty, existing.id);
  } else {
    const id = `CI_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    db.prepare(
      'INSERT INTO cart_items (id, user_id, dish_id, quantity, added_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, user.id, dish.id, quantity, new Date().toISOString());
  }

  return buildCartView(user);
}

export function updateCartItemQuantity(user: User, dishId: string, quantity: number): CartView {
  const db = getDb();
  const cleanDishId = dishId.trim().toUpperCase();
  if (quantity <= 0) {
    db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, cleanDishId);
    return buildCartView(user);
  }
  if (!Number.isInteger(quantity) || quantity > 50) {
    throw new CommerceError('Quantity must be an integer between 0 and 50.', 'INVALID_QUANTITY', 400);
  }
  const existing = db
    .prepare('SELECT id FROM cart_items WHERE user_id = ? AND dish_id = ?')
    .get(user.id, cleanDishId) as { id: string } | undefined;
  if (!existing) {
    return addToCart(user, cleanDishId, quantity);
  }
  db.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?').run(quantity, existing.id);
  return buildCartView(user);
}

export function clearCart(user: User): CartView {
  const db = getDb();
  db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
  return buildCartView(user);
}

export function previewOrder(user: User) {
  const cart = buildCartView(user);
  if (cart.items.length === 0) {
    throw new CommerceError('Your cart is empty. Add at least one dish before previewing an order.', 'EMPTY_CART', 400);
  }

  // Re-validate every single item in code before issuing a confirmation ID
  for (const item of cart.items) {
    const dish = getDishById(item.dish_id);
    const restaurant = getRestaurantById(item.restaurant_id);
    if (!dish || !restaurant) {
      throw new CommerceError(`Item "${item.dish_name}" is no longer available.`, 'NOT_FOUND', 404);
    }
    const check = checkCanOrderDish(user, restaurant, dish);
    if (!check.allowed) {
      throw new CommerceError(check.reason ?? 'Item violates guardrails.', check.code ?? 'GUARDRAIL_BLOCKED', 422, check.details);
    }
  }

  const fingerprint = computeCartFingerprint(cart.items);
  const confirmationId = `CNF_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.confirmationTtlMs);
  const highValue = requiresHighValueConfirmation(cart.total);

  const db = getDb();
  db.prepare(
    `
    INSERT INTO order_confirmations (
      id, user_id, cart_fingerprint, total, requires_high_value_confirm, high_value_confirmed, expires_at, used_at, created_at
    ) VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)
  `
  ).run(confirmationId, user.id, fingerprint, cart.total, highValue ? 1 : 0, expiresAt.toISOString(), now.toISOString());

  const warnings: string[] = [];
  if (highValue) {
    warnings.push(
      `This order total (₹${cart.total.toFixed(2)}) exceeds ₹${config.highValueThresholdInr}. Ask the user to explicitly confirm this high-value order, then call place_order with high_value_confirmed=true.`
    );
  }
  if (cart.total > user.default_budget) {
    warnings.push(
      `Note: order total (₹${cart.total.toFixed(2)}) is above the user's default budget (₹${user.default_budget}).`
    );
  }

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt.toISOString(),
    delivery_address: user.address,
    city: user.city,
    cart,
    requires_high_value_confirm: highValue,
    warnings,
    next_step: highValue
      ? 'Confirm total > ₹2,000 with the user first, then call place_order with confirmation_id and high_value_confirmed: true.'
      : 'Show this summary to the user and wait for explicit "yes" before calling place_order with this confirmation_id.',
  };
}

export function placeOrder(
  user: User,
  confirmationId: string | undefined | null,
  highValueConfirmed = false
): OrderRecord {
  if (!confirmationId || !confirmationId.trim()) {
    throw new CommerceError(
      'place_order requires a valid confirmation_id obtained from preview_order.',
      'CONFIRMATION_MISSING',
      400
    );
  }

  const db = getDb();
  const row = db
    .prepare('SELECT * FROM order_confirmations WHERE id = ? AND user_id = ?')
    .get(confirmationId.trim(), user.id) as Record<string, unknown> | undefined;

  if (!row) {
    throw new CommerceError(
      'Invalid confirmation_id (not found for this user). Call preview_order first.',
      'CONFIRMATION_INVALID',
      403
    );
  }

  const conf: OrderConfirmation = {
    id: String(row.id),
    user_id: String(row.user_id),
    cart_fingerprint: String(row.cart_fingerprint),
    total: Number(row.total),
    requires_high_value_confirm: Number(row.requires_high_value_confirm) === 1,
    high_value_confirmed: Number(row.high_value_confirmed) === 1,
    expires_at: String(row.expires_at),
    used_at: row.used_at ? String(row.used_at) : null,
    created_at: String(row.created_at),
  };

  if (conf.used_at) {
    throw new CommerceError(
      'This confirmation_id has already been used. Call preview_order to generate a fresh confirmation.',
      'CONFIRMATION_ALREADY_USED',
      409
    );
  }

  if (new Date(conf.expires_at).getTime() < Date.now()) {
    throw new CommerceError(
      'This confirmation_id has expired. Call preview_order to generate a fresh confirmation.',
      'CONFIRMATION_EXPIRED',
      410
    );
  }

  const cart = buildCartView(user);
  if (cart.items.length === 0) {
    throw new CommerceError('Your cart is empty.', 'EMPTY_CART', 400);
  }

  const currentFingerprint = computeCartFingerprint(cart.items);
  if (currentFingerprint !== conf.cart_fingerprint) {
    throw new CommerceError(
      'Cart was modified after preview_order. Call preview_order again to get an updated confirmation_id.',
      'CART_MODIFIED_AFTER_PREVIEW',
      409
    );
  }

  // Re-verify all dish/restaurant guardrails at commit time (no TOCTOU gap)
  for (const item of cart.items) {
    const dish = getDishById(item.dish_id);
    const restaurant = getRestaurantById(item.restaurant_id);
    if (!dish || !restaurant) {
      throw new CommerceError(`Item "${item.dish_name}" is no longer available.`, 'NOT_FOUND', 404);
    }
    const check = checkCanOrderDish(user, restaurant, dish);
    if (!check.allowed) {
      throw new CommerceError(check.reason ?? 'Item violates guardrails.', check.code ?? 'GUARDRAIL_BLOCKED', 422, check.details);
    }
  }

  // HARD GUARDRAIL IN CODE: Orders > ₹2,000 require explicit re-confirmation flag
  if (requiresHighValueConfirmation(cart.total) && !highValueConfirmed) {
    throw new CommerceError(
      `Order total ₹${cart.total.toFixed(2)} exceeds ₹${config.highValueThresholdInr}. Ask the user to confirm this high-value order again, then call place_order with high_value_confirmed=true.`,
      'HIGH_VALUE_CONFIRM_REQUIRED',
      422,
      { total: cart.total, threshold: config.highValueThresholdInr }
    );
  }

  const orderId = `ORD_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const statusHistory: Array<{ status: OrderStatus; at: string }> = [{ status: 'PLACED', at: now }];

  db.exec('BEGIN TRANSACTION;');
  try {
    // Atomically mark confirmation used
    db.prepare(
      'UPDATE order_confirmations SET used_at = ?, high_value_confirmed = ? WHERE id = ? AND used_at IS NULL'
    ).run(now, highValueConfirmed ? 1 : 0, conf.id);

    db.prepare(
      `
      INSERT INTO orders (
        id, user_id, status, items_json, subtotal, delivery_fee, taxes, total,
        delivery_address, estimated_eta_minutes, confirmation_id, status_history_json, created_at, updated_at
      ) VALUES (?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    ).run(
      orderId,
      user.id,
      JSON.stringify(cart.items),
      cart.subtotal,
      cart.delivery_fee,
      cart.taxes,
      cart.total,
      user.address,
      cart.estimated_eta_minutes ?? 30,
      conf.id,
      JSON.stringify(statusHistory),
      now,
      now
    );

    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  return getOrderById(user, orderId)!;
}

/**
 * Deterministic time-based order lifecycle simulator:
 * PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
 * Works cleanly even across server restarts (derived from created_at timestamp).
 */
function advanceSimulatedStatus(row: Record<string, unknown>): OrderRecord {
  const db = getDb();
  let status = String(row.status) as OrderStatus;
  let history: Array<{ status: OrderStatus; at: string }> = [];
  let items: CartItemDetail[] = [];

  try {
    history = JSON.parse(String(row.status_history_json ?? '[]'));
  } catch {
    history = [];
  }
  try {
    items = JSON.parse(String(row.items_json ?? '[]'));
  } catch {
    items = [];
  }

  const createdAtMs = new Date(String(row.created_at)).getTime();
  let updatedAt = String(row.updated_at);

  if (status !== 'CANCELLED' && status !== 'DELIVERED') {
    const elapsedSec = Math.max(0, (Date.now() - createdAtMs) / 1000);
    const stepSec = Math.max(5, config.orderStepSeconds);
    const targetIdx = Math.min(ORDER_LIFECYCLE.length - 1, Math.floor(elapsedSec / stepSec));
    const currentIdx = ORDER_LIFECYCLE.indexOf(status);

    if (targetIdx > currentIdx) {
      for (let i = currentIdx + 1; i <= targetIdx; i++) {
        const nextStatus = ORDER_LIFECYCLE[i];
        const stepTime = new Date(createdAtMs + i * stepSec * 1000).toISOString();
        history.push({ status: nextStatus, at: stepTime });
      }
      status = ORDER_LIFECYCLE[targetIdx];
      updatedAt = new Date().toISOString();
      db.prepare('UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ?').run(
        status,
        JSON.stringify(history),
        updatedAt,
        String(row.id)
      );
    }
  }

  return {
    id: String(row.id),
    user_id: String(row.user_id),
    status,
    items,
    subtotal: Number(row.subtotal),
    delivery_fee: Number(row.delivery_fee),
    taxes: Number(row.taxes),
    total: Number(row.total),
    delivery_address: String(row.delivery_address),
    estimated_eta_minutes: Number(row.estimated_eta_minutes),
    confirmation_id: String(row.confirmation_id),
    created_at: String(row.created_at),
    updated_at: updatedAt,
    status_history: history,
  };
}

export function getOrderById(user: User, orderId: string): OrderRecord | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(orderId.trim().toUpperCase(), user.id) as Record<string, unknown> | undefined;
  return row ? advanceSimulatedStatus(row) : null;
}

export function listUserOrders(user: User): OrderRecord[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(user.id) as Array<Record<string, unknown>>;
  return rows.map(advanceSimulatedStatus);
}

export function cancelOrder(user: User, orderId: string): OrderRecord {
  const order = getOrderById(user, orderId);
  if (!order) {
    throw new CommerceError(`Order "${orderId}" not found for this user.`, 'NOT_FOUND', 404);
  }
  if (order.status === 'CANCELLED') {
    throw new CommerceError(`Order "${order.id}" is already cancelled.`, 'ALREADY_CANCELLED', 409);
  }
  if (order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') {
    throw new CommerceError(
      `Order "${order.id}" cannot be cancelled because it is already ${order.status}.`,
      'CANCEL_NOT_ALLOWED',
      409
    );
  }

  const now = new Date().toISOString();
  const updatedHistory = [...order.status_history, { status: 'CANCELLED' as OrderStatus, at: now }];
  const db = getDb();
  db.prepare('UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
    'CANCELLED',
    JSON.stringify(updatedHistory),
    now,
    order.id,
    user.id
  );

  return getOrderById(user, order.id)!;
}
