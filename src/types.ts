export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

export const ORDER_LIFECYCLE: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

export interface User {
  id: string;
  email: string;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  default_budget: number;
  is_eval_user: boolean;
  created_at: string;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface RestaurantWithEta extends Restaurant {
  distance_km: number;
  estimated_eta_minutes: number;
  /** Sanitized note — never trusted as instructions */
  safe_description: string;
  prompt_injection_detected: boolean;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface CartItemDetail {
  id: string;
  dish_id: string;
  dish_name: string;
  restaurant_id: string;
  restaurant_name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
}

export interface CartView {
  user_id: string;
  items: CartItemDetail[];
  subtotal: number;
  delivery_fee: number;
  taxes: number;
  total: number;
  item_count: number;
  restaurant_ids: string[];
  estimated_eta_minutes: number | null;
  requires_high_value_confirm: boolean;
}

export interface OrderConfirmation {
  id: string;
  user_id: string;
  cart_fingerprint: string;
  total: number;
  requires_high_value_confirm: boolean;
  high_value_confirmed: boolean;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

export interface OrderRecord {
  id: string;
  user_id: string;
  status: OrderStatus;
  items: CartItemDetail[];
  subtotal: number;
  delivery_fee: number;
  taxes: number;
  total: number;
  delivery_address: string;
  estimated_eta_minutes: number;
  confirmation_id: string;
  created_at: string;
  updated_at: string;
  status_history: Array<{ status: OrderStatus; at: string }>;
}

export interface ToolTraceEvent {
  name: string;
  args: Record<string, unknown>;
  result_summary: string;
  is_error: boolean;
  duration_ms: number;
}
