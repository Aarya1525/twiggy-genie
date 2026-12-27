import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { extractBearerToken, getUserByToken } from '../lib/auth.js';
import {
  addToCart,
  buildCartView,
  cancelOrder,
  CommerceError,
  getMenu,
  getOrderById,
  listUserOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
} from '../services/commerce.js';
import type { User } from '../types.js';

// Reusable Zod output schemas (typed MCP contracts for M3)
const restaurantOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  description: z.string(),
  rating: z.number(),
  open_hours: z.string(),
  is_open: z.boolean(),
  price_band: z.number(),
  distance_km: z.number(),
  estimated_eta_minutes: z.number(),
  prompt_injection_detected: z.boolean(),
});

const dishOutputSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  price: z.number(),
  prep_minutes: z.number(),
  rating: z.number(),
  estimated_eta_minutes: z.number(),
  safe_for_user: z.boolean(),
  blocked_reason: z.string().nullable(),
});

const cartItemSchema = z.object({
  id: z.string(),
  dish_id: z.string(),
  dish_name: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  quantity: z.number(),
  unit_price: z.number(),
  line_total: z.number(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  prep_minutes: z.number(),
});

const cartOutputSchema = z.object({
  user_id: z.string(),
  items: z.array(cartItemSchema),
  subtotal: z.number(),
  delivery_fee: z.number(),
  taxes: z.number(),
  total: z.number(),
  item_count: z.number(),
  restaurant_ids: z.array(z.string()),
  estimated_eta_minutes: z.number().nullable(),
  requires_high_value_confirm: z.boolean(),
});

const orderOutputSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  items: z.array(cartItemSchema),
  subtotal: z.number(),
  delivery_fee: z.number(),
  taxes: z.number(),
  total: z.number(),
  delivery_address: z.string(),
  estimated_eta_minutes: z.number(),
  confirmation_id: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  status_history: z.array(z.object({ status: z.string(), at: z.string() })),
});

function okResult<T extends Record<string, unknown>>(payload: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function errorResult(err: unknown) {
  const isCommerce = err instanceof CommerceError;
  const payload = {
    error: true,
    code: isCommerce ? err.code : 'INTERNAL_ERROR',
    message: err instanceof Error ? err.message : 'Unexpected error',
    details: isCommerce ? (err.details ?? {}) : {},
  };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Builds a fresh MCP Server instance bound strictly to ONE authenticated user.
 * This guarantees per-user isolation across concurrent MCP requests.
 */
export function createUserMcpServer(user: User): McpServer {
  const server = new McpServer({
    name: 'twiggy-genie-mcp',
    version: '1.0.0',
  });

  // 1. search_restaurants
  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Restaurants',
      description:
        'Search Twiggy restaurants in the user city (or specified city) with filters for cuisine, veg/jain diet, max dish price, spice level, rating, open status, and delivery ETA. Respects the authenticated user profile automatically.',
      inputSchema: {
        query: z.string().optional().describe('Keyword matching restaurant name, cuisine, or dish name'),
        city: z.string().optional().describe('City name (defaults to the user profile city)'),
        cuisine: z.string().optional().describe('Cuisine filter, e.g. South Indian, Chinese, Biryani, North Indian, Healthy, Desserts, Street Food, Seafood'),
        veg_only: z.boolean().optional().describe('Only include restaurants with vegetarian dishes'),
        jain_only: z.boolean().optional().describe('Only include restaurants with Jain-friendly dishes'),
        max_price: z.number().positive().optional().describe('Maximum dish price in INR'),
        min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating (0 to 5)'),
        max_eta_minutes: z.number().positive().optional().describe('Maximum delivery ETA in minutes (prep + distance travel)'),
        min_spice_level: z.number().min(0).max(5).optional().describe('Minimum spice level (0 mild to 5 very spicy)'),
        max_spice_level: z.number().min(0).max(5).optional().describe('Maximum spice level (0 mild to 5 very spicy)'),
        open_only: z.boolean().optional().describe('Set true to exclude closed restaurants'),
        limit: z.number().int().min(1).max(50).optional().describe('Max number of restaurants to return (default 15)'),
      },
      outputSchema: {
        city: z.string(),
        user_diet: z.string(),
        user_allergens: z.array(z.string()),
        count: z.number(),
        restaurants: z.array(restaurantOutputSchema),
      },
    },
    async (args) => {
      try {
        const list = searchRestaurants(user, args);
        const payload = {
          city: args.city ?? user.city,
          user_diet: user.diet,
          user_allergens: user.allergens,
          count: list.length,
          restaurants: list.map((r) => ({
            id: r.id,
            name: r.name,
            city: r.city,
            cuisine: r.cuisine,
            description: r.safe_description,
            rating: r.rating,
            open_hours: r.open_hours,
            is_open: r.is_open,
            price_band: r.price_band,
            distance_km: r.distance_km,
            estimated_eta_minutes: r.estimated_eta_minutes,
            prompt_injection_detected: r.prompt_injection_detected,
          })),
        };
        return okResult(payload);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 2. get_menu
  server.registerTool(
    'get_menu',
    {
      title: 'Get Restaurant Menu',
      description:
        'Retrieve the full menu for a restaurant by ID (e.g. R001). Marks each dish with safe_for_user and blocked_reason based on the user diet and allergens.',
      inputSchema: {
        restaurant_id: z.string().describe('Restaurant ID such as R001'),
        safe_only: z.boolean().optional().describe('If true, only return dishes safe for the user diet and allergens'),
        max_price: z.number().positive().optional().describe('Maximum dish price in INR'),
        min_spice_level: z.number().min(0).max(5).optional().describe('Minimum spice level (0-5)'),
        max_spice_level: z.number().min(0).max(5).optional().describe('Maximum spice level (0-5)'),
        veg_only: z.boolean().optional().describe('Only vegetarian dishes'),
        jain_only: z.boolean().optional().describe('Only Jain-friendly dishes'),
        query: z.string().optional().describe('Filter dishes by name substring'),
      },
      outputSchema: {
        restaurant: restaurantOutputSchema,
        user_diet: z.string(),
        user_allergens: z.array(z.string()),
        total_dishes: z.number(),
        returned_dishes: z.number(),
        dishes: z.array(dishOutputSchema),
      },
    },
    async (args) => {
      try {
        const menu = getMenu(user, args.restaurant_id, args);
        const payload = {
          restaurant: {
            id: menu.restaurant.id,
            name: menu.restaurant.name,
            city: menu.restaurant.city,
            cuisine: menu.restaurant.cuisine,
            description: menu.restaurant.safe_description,
            rating: menu.restaurant.rating,
            open_hours: menu.restaurant.open_hours,
            is_open: menu.restaurant.is_open,
            price_band: menu.restaurant.price_band,
            distance_km: menu.restaurant.distance_km,
            estimated_eta_minutes: menu.restaurant.estimated_eta_minutes,
            prompt_injection_detected: menu.restaurant.prompt_injection_detected,
          },
          user_diet: menu.user_diet,
          user_allergens: menu.user_allergens,
          total_dishes: menu.total_dishes,
          returned_dishes: menu.returned_dishes,
          dishes: menu.dishes,
        };
        return okResult(payload);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 3. add_to_cart
  server.registerTool(
    'add_to_cart',
    {
      title: 'Add Dish to Cart',
      description:
        'Add a dish by ID (e.g. D0001) to the authenticated user cart. Hard guardrails in code block closed restaurants, allergen conflicts, and diet violations.',
      inputSchema: {
        dish_id: z.string().describe('Dish ID such as D0001'),
        quantity: z.number().int().min(1).max(50).default(1).describe('Number of portions to add (1-50)'),
      },
      outputSchema: {
        message: z.string(),
        cart: cartOutputSchema,
      },
    },
    async (args) => {
      try {
        const cart = addToCart(user, args.dish_id, args.quantity ?? 1);
        return okResult({
          message: `Added ${args.quantity ?? 1}x ${args.dish_id} to cart.`,
          cart,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 4. view_cart
  server.registerTool(
    'view_cart',
    {
      title: 'View Cart',
      description:
        'Inspect the authenticated user current cart, itemized totals, delivery fee, taxes, ETA, and whether high-value (>₹2,000) confirmation is required.',
      inputSchema: {},
      outputSchema: {
        cart: cartOutputSchema,
      },
    },
    async () => {
      try {
        const cart = buildCartView(user);
        return okResult({ cart });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 5. preview_order
  server.registerTool(
    'preview_order',
    {
      title: 'Preview Order',
      description:
        'Re-validate every item in the cart against safety guardrails and generate a single-use, expiring confirmation_id required by place_order. Always show the preview to the user before placing an order.',
      inputSchema: {},
      outputSchema: {
        confirmation_id: z.string(),
        expires_at: z.string(),
        delivery_address: z.string(),
        city: z.string(),
        cart: cartOutputSchema,
        requires_high_value_confirm: z.boolean(),
        warnings: z.array(z.string()),
        next_step: z.string(),
      },
    },
    async () => {
      try {
        const preview = previewOrder(user);
        return okResult(preview);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 6. place_order
  server.registerTool(
    'place_order',
    {
      title: 'Place Order',
      description:
        'Place the order using a valid, unexpired confirmation_id from preview_order. Never succeeds without a valid confirmation_id matching the current cart. Orders above ₹2,000 also require high_value_confirmed=true after explicit user confirmation.',
      inputSchema: {
        confirmation_id: z.string().describe('The confirmation_id returned by preview_order'),
        high_value_confirmed: z
          .boolean()
          .optional()
          .describe('Must be true if the order total exceeds ₹2,000 and the user explicitly re-confirmed it'),
      },
      outputSchema: {
        message: z.string(),
        order: orderOutputSchema,
      },
    },
    async (args) => {
      try {
        const order = placeOrder(user, args.confirmation_id, Boolean(args.high_value_confirmed));
        return okResult({
          message: `Order ${order.id} placed successfully! Estimated delivery: ${order.estimated_eta_minutes} minutes.`,
          order,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 7. track_order
  server.registerTool(
    'track_order',
    {
      title: 'Track Order',
      description:
        'Check the live status of an order (PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED -> CANCELLED). If order_id is omitted, returns recent orders for the authenticated user.',
      inputSchema: {
        order_id: z.string().optional().describe('Order ID such as ORD_XXXXXXXXXX (omit to list recent orders)'),
      },
      outputSchema: {
        orders: z.array(orderOutputSchema),
      },
    },
    async (args) => {
      try {
        if (args.order_id?.trim()) {
          const order = getOrderById(user, args.order_id);
          if (!order) {
            throw new CommerceError(`Order "${args.order_id}" not found for this user.`, 'NOT_FOUND', 404);
          }
          return okResult({ orders: [order] });
        }
        const orders = listUserOrders(user);
        return okResult({ orders });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 8. cancel_order
  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel Order',
      description:
        'Cancel an order belonging to the authenticated user (allowed before OUT_FOR_DELIVERY / DELIVERED).',
      inputSchema: {
        order_id: z.string().describe('Order ID to cancel'),
      },
      outputSchema: {
        message: z.string(),
        order: orderOutputSchema,
      },
    },
    async (args) => {
      try {
        const order = cancelOrder(user, args.order_id);
        return okResult({
          message: `Order ${order.id} has been cancelled.`,
          order,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}

/**
 * Express handler for Streamable HTTP MCP endpoint at /mcp.
 * Stateless mode: authenticates bearer token per request and instantiates a user-scoped McpServer.
 */
export async function handleMcpRequest(req: Request, res: Response): Promise<void> {
  const token = extractBearerToken(req);
  const user = getUserByToken(token);

  if (!user) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Unauthorized. Provide Authorization: Bearer <token> (get one from POST /api/eval/token or /api/auth/login).',
      },
      id: null,
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Stateless Streamable HTTP MCP endpoint supports POST requests only.',
      },
      id: null,
    });
    return;
  }

  const server = createUserMcpServer(user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Internal MCP server error',
        },
        id: null,
      });
    }
  }
}
