import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { getDb } from '../db.js';
import { getCityCenter, normalizeCityName } from './geo.js';
import { normalizeAllergens } from './guardrails.js';
import type { Diet, User } from '../types.js';

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface AuthRequest extends Request {
  user?: User;
  bearerToken?: string;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function rowToUser(row: Record<string, unknown>): User {
  let allergens: string[] = [];
  try {
    const parsed = JSON.parse(String(row.allergens_json ?? '[]'));
    if (Array.isArray(parsed)) allergens = parsed.map(String);
  } catch {
    allergens = [];
  }

  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    city: String(row.city),
    address: String(row.address),
    lat: Number(row.lat),
    lng: Number(row.lng),
    diet: String(row.diet) as Diet,
    allergens,
    default_budget: Number(row.default_budget),
    is_eval_user: Number(row.is_eval_user) === 1,
    created_at: String(row.created_at),
  };
}

export function createSessionToken(userId: string): string {
  const db = getDb();
  const rawToken = `twg_${crypto.randomBytes(24).toString('base64url')}`;
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const expires = new Date(now.getTime() + TOKEN_TTL_MS);

  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(tokenHash, userId, now.toISOString(), expires.toISOString());

  return rawToken;
}

export function getUserByToken(token: string | undefined | null): User | null {
  if (!token || !token.trim()) return null;
  const db = getDb();
  const tokenHash = hashToken(token.trim());
  const row = db
    .prepare(
      `
      SELECT u.*, s.expires_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `
    )
    .get(tokenHash) as Record<string, unknown> | undefined;

  if (!row) return null;
  if (new Date(String(row.expires_at)).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return rowToUser(row);
}

export function getUserById(userId: string): User | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToUser(row) : null;
}

export function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

export function requireAuth(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  const user = getUserByToken(token);
  if (!user || !token) {
    res.status(401).json({
      error: 'Authentication required. Provide Authorization: Bearer <token>.',
    });
    return;
  }
  req.user = user;
  req.bearerToken = token;
  next();
}

export function createUser(input: {
  email: string;
  password: string;
  name: string;
  city?: string;
  address?: string;
  lat?: number;
  lng?: number;
  diet?: Diet;
  allergens?: string[];
  default_budget?: number;
  is_eval_user?: boolean;
}): { user: User; token: string } {
  const db = getDb();
  const city = normalizeCityName(input.city ?? 'Bengaluru');
  const center = getCityCenter(city);
  const userId = `U_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const allergens = normalizeAllergens(input.allergens ?? []);
  const diet: Diet = input.diet ?? 'veg';
  const budget = Number.isFinite(input.default_budget) && Number(input.default_budget) > 0
    ? Number(input.default_budget)
    : 500;
  const now = new Date().toISOString();

  db.prepare(
    `
    INSERT INTO users (
      id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, default_budget, is_eval_user, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `
  ).run(
    userId,
    input.email.trim().toLowerCase(),
    hashPassword(input.password),
    input.name.trim(),
    city,
    input.address?.trim() || center.defaultAddress,
    input.lat ?? center.lat,
    input.lng ?? center.lng,
    diet,
    JSON.stringify(allergens),
    budget,
    input.is_eval_user ? 1 : 0,
    now
  );

  const user = getUserById(userId)!;
  const token = createSessionToken(userId);
  return { user, token };
}

/**
 * Required evaluation contract helper (POST /api/eval/token).
 * Always creates a fresh isolated user with the requested profile and returns a bearer token.
 */
export function createEvalUser(profile: {
  diet: Diet;
  allergens?: string[];
  city?: string;
  budget?: number;
  address?: string;
}): { user: User; token: string } {
  const slug = crypto.randomBytes(5).toString('hex');
  return createUser({
    email: `eval-${slug}@twiggy.eval`,
    password: crypto.randomBytes(16).toString('hex'),
    name: `Eval User (${profile.diet})`,
    city: profile.city ?? 'Bengaluru',
    address: profile.address,
    diet: profile.diet,
    allergens: profile.allergens ?? [],
    default_budget: profile.budget ?? 500,
    is_eval_user: true,
  });
}

export function authenticateUser(email: string, password: string): { user: User; token: string } | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM users WHERE email = ?')
    .get(email.trim().toLowerCase()) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (!verifyPassword(password, String(row.password_hash))) return null;
  const user = rowToUser(row);
  const token = createSessionToken(user.id);
  return { user, token };
}

export function updateUserProfile(
  userId: string,
  updates: {
    name?: string;
    city?: string;
    address?: string;
    lat?: number;
    lng?: number;
    diet?: Diet;
    allergens?: string[];
    default_budget?: number;
  }
): User {
  const current = getUserById(userId);
  if (!current) {
    throw new Error('User not found.');
  }

  const city = updates.city ? normalizeCityName(updates.city) : current.city;
  const cityChanged = city.toLowerCase() !== current.city.toLowerCase();
  const center = getCityCenter(city);

  const address = updates.address?.trim() || (cityChanged ? center.defaultAddress : current.address);
  const lat = updates.lat ?? (cityChanged ? center.lat : current.lat);
  const lng = updates.lng ?? (cityChanged ? center.lng : current.lng);
  const name = updates.name?.trim() || current.name;
  const diet = updates.diet ?? current.diet;
  const allergens = updates.allergens !== undefined ? normalizeAllergens(updates.allergens) : current.allergens;
  const defaultBudget =
    updates.default_budget !== undefined && updates.default_budget > 0
      ? Number(updates.default_budget)
      : current.default_budget;

  const db = getDb();
  db.prepare(
    `
    UPDATE users
    SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, default_budget = ?
    WHERE id = ?
  `
  ).run(name, city, address, lat, lng, diet, JSON.stringify(allergens), defaultBudget, userId);

  return getUserById(userId)!;
}
