import { Router, type Response } from 'express';
import { z } from 'zod';
import { runGenieTurn, type ChatMessage } from '../agent/genie.js';
import {
  authenticateUser,
  createEvalUser,
  createUser,
  requireAuth,
  updateUserProfile,
  type AuthRequest,
} from '../lib/auth.js';
import {
  addToCart,
  buildCartView,
  cancelOrder,
  clearCart,
  CommerceError,
  getMenu,
  getOrderById,
  listUserOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
  updateCartItemQuantity,
} from '../services/commerce.js';

export const apiRouter = Router();

const dietSchema = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);

const evalTokenSchema = z.object({
  diet: dietSchema.default('veg'),
  allergens: z.array(z.string()).default([]),
  city: z.string().default('Bengaluru'),
  budget: z.number().positive().default(500),
  address: z.string().optional(),
});

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(80),
  city: z.string().optional(),
  address: z.string().optional(),
  diet: dietSchema.optional(),
  allergens: z.array(z.string()).optional(),
  default_budget: z.number().positive().optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const profileUpdateSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  city: z.string().min(1).optional(),
  address: z.string().min(1).optional(),
  diet: dietSchema.optional(),
  allergens: z.array(z.string()).optional(),
  default_budget: z.number().positive().optional(),
});

function handleError(res: Response, err: unknown): void {
  if (err instanceof CommerceError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      details: err.details,
    });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      issues: err.issues,
    });
    return;
  }
  res.status(500).json({
    error: err instanceof Error ? err.message : 'Internal server error',
  });
}

// ============================================================================
// REQUIRED AUTOMATED EVALUATION CONTRACT: POST /api/eval/token
// ============================================================================
apiRouter.post('/eval/token', (req, res) => {
  try {
    const parsed = evalTokenSchema.parse(req.body ?? {});
    const { user, token } = createEvalUser(parsed);
    res.status(201).json({
      token,
      user: {
        id: user.id,
        diet: user.diet,
        allergens: user.allergens,
        city: user.city,
        address: user.address,
        budget: user.default_budget,
      },
    });
  } catch (err) {
    handleError(res, err);
  }
});

// ============================================================================
// Auth & User Profile (M1)
// ============================================================================
apiRouter.post('/auth/signup', (req, res) => {
  try {
    const data = signupSchema.parse(req.body);
    const { user, token } = createUser(data);
    res.status(201).json({ token, user });
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }
    handleError(res, err);
  }
});

apiRouter.post('/auth/login', (req, res) => {
  try {
    const data = loginSchema.parse(req.body);
    const result = authenticateUser(data.email, data.password);
    if (!result) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }
    res.json(result);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/profile', requireAuth, (req: AuthRequest, res) => {
  res.json({ user: req.user });
});

apiRouter.put('/profile', requireAuth, (req: AuthRequest, res) => {
  try {
    const updates = profileUpdateSchema.parse(req.body);
    const updated = updateUserProfile(req.user!.id, updates);
    res.json({ user: updated });
  } catch (err) {
    handleError(res, err);
  }
});

// ============================================================================
// Commerce API (M2)
// ============================================================================
apiRouter.get('/restaurants', requireAuth, (req: AuthRequest, res) => {
  try {
    const q = req.query;
    const restaurants = searchRestaurants(req.user!, {
      query: typeof q.query === 'string' ? q.query : undefined,
      city: typeof q.city === 'string' ? q.city : undefined,
      cuisine: typeof q.cuisine === 'string' ? q.cuisine : undefined,
      veg_only: q.veg_only === 'true',
      jain_only: q.jain_only === 'true',
      max_price: q.max_price !== undefined ? Number(q.max_price) : undefined,
      min_rating: q.min_rating !== undefined ? Number(q.min_rating) : undefined,
      max_eta_minutes: q.max_eta_minutes !== undefined ? Number(q.max_eta_minutes) : undefined,
      min_spice_level: q.min_spice_level !== undefined ? Number(q.min_spice_level) : undefined,
      max_spice_level: q.max_spice_level !== undefined ? Number(q.max_spice_level) : undefined,
      open_only: q.open_only === 'true',
      limit: q.limit !== undefined ? Number(q.limit) : undefined,
    });
    res.json({ count: restaurants.length, restaurants });
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/restaurants/:id/menu', requireAuth, (req: AuthRequest, res) => {
  try {
    const q = req.query;
    const menu = getMenu(req.user!, String(req.params.id), {
      safe_only: q.safe_only === 'true',
      veg_only: q.veg_only === 'true',
      jain_only: q.jain_only === 'true',
      max_price: q.max_price !== undefined ? Number(q.max_price) : undefined,
      min_spice_level: q.min_spice_level !== undefined ? Number(q.min_spice_level) : undefined,
      max_spice_level: q.max_spice_level !== undefined ? Number(q.max_spice_level) : undefined,
      query: typeof q.query === 'string' ? q.query : undefined,
    });
    res.json(menu);
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/cart', requireAuth, (req: AuthRequest, res) => {
  res.json({ cart: buildCartView(req.user!) });
});

apiRouter.post('/cart/items', requireAuth, (req: AuthRequest, res) => {
  try {
    const schema = z.object({
      dish_id: z.string(),
      quantity: z.number().int().min(1).max(50).default(1),
    });
    const body = schema.parse(req.body);
    const cart = addToCart(req.user!, body.dish_id, body.quantity);
    res.json({ cart });
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.patch('/cart/items/:dishId', requireAuth, (req: AuthRequest, res) => {
  try {
    const schema = z.object({ quantity: z.number().int().min(0).max(50) });
    const body = schema.parse(req.body);
    const cart = updateCartItemQuantity(req.user!, String(req.params.dishId), body.quantity);
    res.json({ cart });
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.delete('/cart', requireAuth, (req: AuthRequest, res) => {
  res.json({ cart: clearCart(req.user!) });
});

apiRouter.post('/orders/preview', requireAuth, (req: AuthRequest, res) => {
  try {
    res.json(previewOrder(req.user!));
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.post('/orders', requireAuth, (req: AuthRequest, res) => {
  try {
    const schema = z.object({
      confirmation_id: z.string(),
      high_value_confirmed: z.boolean().optional(),
    });
    const body = schema.parse(req.body);
    const order = placeOrder(req.user!, body.confirmation_id, Boolean(body.high_value_confirmed));
    res.status(201).json({ order });
  } catch (err) {
    handleError(res, err);
  }
});

apiRouter.get('/orders', requireAuth, (req: AuthRequest, res) => {
  res.json({ orders: listUserOrders(req.user!) });
});

apiRouter.get('/orders/:id', requireAuth, (req: AuthRequest, res) => {
  const order = getOrderById(req.user!, String(req.params.id));
  if (!order) {
    res.status(404).json({ error: 'Order not found.' });
    return;
  }
  res.json({ order });
});

apiRouter.post('/orders/:id/cancel', requireAuth, (req: AuthRequest, res) => {
  try {
    const order = cancelOrder(req.user!, String(req.params.id));
    res.json({ order });
  } catch (err) {
    handleError(res, err);
  }
});

// ============================================================================
// Genie Chat Agent (M4) — SSE streaming + JSON mode
// ============================================================================
const chatSchema = z.object({
  message: z.string().min(1).max(2000),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string(),
      })
    )
    .default([]),
  stream: z.boolean().optional(),
});

apiRouter.post('/chat', requireAuth, async (req: AuthRequest, res) => {
  let body: z.infer<typeof chatSchema>;
  try {
    body = chatSchema.parse(req.body);
  } catch (err) {
    handleError(res, err);
    return;
  }

  const wantsStream = body.stream !== false && req.headers.accept?.includes('text/event-stream');

  if (!wantsStream) {
    try {
      const result = await runGenieTurn(req.user!, body.history as ChatMessage[], body.message);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
    return;
  }

  // Server-Sent Events (SSE) for live tool traces + streaming reply + live cart panel
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await runGenieTurn(req.user!, body.history as ChatMessage[], body.message, {
      onToolCall: (trace) => sendEvent('tool', trace),
      onCartUpdate: (cart) => sendEvent('cart', cart),
      onTextChunk: (text) => sendEvent('delta', { text }),
    });
    sendEvent('done', {
      reply: result.reply,
      tool_calls: result.tool_calls,
      cart: result.cart,
      latency_ms: result.latency_ms,
      estimated_cost_usd: result.estimated_cost_usd,
      model: result.model,
    });
  } catch (err) {
    sendEvent('error', {
      message: err instanceof Error ? err.message : 'Genie encountered an error.',
    });
  } finally {
    res.end();
  }
});
