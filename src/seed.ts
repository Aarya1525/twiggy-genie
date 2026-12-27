import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { getDb } from './db.js';
import { getCityCenter } from './lib/geo.js';

interface RawRestaurant {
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

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

function hashPasswordSimple(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function seedIfEmpty(force = false): { restaurants: number; dishes: number; seeded: boolean } {
  const db = getDb();

  const existing = db.prepare('SELECT COUNT(*) as c FROM restaurants').get() as { c: number };
  if (existing.c > 0 && !force) {
    const dCount = db.prepare('SELECT COUNT(*) as c FROM dishes').get() as { c: number };
    ensureDemoUsers(db);
    return { restaurants: existing.c, dishes: dCount.c, seeded: false };
  }

  const restaurantsPath = path.join(config.datasetDir, 'restaurants.json');
  const dishesPath = path.join(config.datasetDir, 'dishes.json');

  const restaurants = JSON.parse(fs.readFileSync(restaurantsPath, 'utf-8')) as RawRestaurant[];
  const dishes = JSON.parse(fs.readFileSync(dishesPath, 'utf-8')) as RawDish[];

  const upsertRestaurant = db.prepare(`
    INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      city = excluded.city,
      cuisine = excluded.cuisine,
      description = excluded.description,
      lat = excluded.lat,
      lng = excluded.lng,
      rating = excluded.rating,
      open_hours = excluded.open_hours,
      is_open = excluded.is_open,
      price_band = excluded.price_band
  `);

  const upsertDish = db.prepare(`
    INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens_json, price, prep_minutes, rating)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      restaurant_id = excluded.restaurant_id,
      name = excluded.name,
      veg_type = excluded.veg_type,
      jain_friendly = excluded.jain_friendly,
      spice_level = excluded.spice_level,
      allergens_json = excluded.allergens_json,
      price = excluded.price,
      prep_minutes = excluded.prep_minutes,
      rating = excluded.rating
  `);

  db.exec('BEGIN TRANSACTION;');
  try {
    for (const r of restaurants) {
      upsertRestaurant.run(
        r.id,
        r.name,
        r.city,
        r.cuisine,
        r.description,
        r.lat,
        r.lng,
        r.rating,
        r.open_hours,
        r.is_open ? 1 : 0,
        r.price_band
      );
    }

    for (const d of dishes) {
      upsertDish.run(
        d.id,
        d.restaurant_id,
        d.name,
        d.veg_type,
        d.jain_friendly ? 1 : 0,
        d.spice_level,
        JSON.stringify(d.allergens ?? []),
        d.price,
        d.prep_minutes,
        d.rating
      );
    }

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  ensureDemoUsers(db);
  return { restaurants: restaurants.length, dishes: dishes.length, seeded: true };
}

function ensureDemoUsers(db: ReturnType<typeof getDb>): void {
  const demoUsers = [
    {
      id: 'U_DEMO_VEG',
      email: 'priya@twiggy.demo',
      password: 'password123',
      name: 'Priya Sharma',
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['peanut'],
      budget: 500,
    },
    {
      id: 'U_DEMO_JAIN',
      email: 'aarav@twiggy.demo',
      password: 'password123',
      name: 'Aarav Mehta',
      city: 'Mumbai',
      diet: 'jain',
      allergens: ['gluten'],
      budget: 600,
    },
    {
      id: 'U_DEMO_NONVEG',
      email: 'kabir@twiggy.demo',
      password: 'password123',
      name: 'Kabir Nair',
      city: 'Chennai',
      diet: 'nonveg',
      allergens: ['shellfish'],
      budget: 800,
    },
  ];

  const insert = db.prepare(`
    INSERT OR IGNORE INTO users (
      id, email, password_hash, name, city, address, lat, lng, diet, allergens_json, default_budget, is_eval_user, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);

  const now = new Date().toISOString();
  for (const u of demoUsers) {
    const center = getCityCenter(u.city);
    insert.run(
      u.id,
      u.email,
      hashPasswordSimple(u.password),
      u.name,
      u.city,
      center.defaultAddress,
      center.lat,
      center.lng,
      u.diet,
      JSON.stringify(u.allergens),
      u.budget,
      now
    );
  }
}

// Allow running directly via `npm run seed`
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
if (isDirectRun) {
  const result = seedIfEmpty(true);
  console.log(`Seed complete: ${result.restaurants} restaurants, ${result.dishes} dishes.`);
}
