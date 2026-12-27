import 'dotenv/config';
import path from 'node:path';

export const config = {
  port: Number(process.env.PORT ?? 3000),
  authSecret: process.env.AUTH_SECRET ?? 'twiggy-dev-secret-change-in-production',
  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  geminiModel: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
  databasePath: path.resolve(process.cwd(), process.env.DATABASE_PATH ?? './data/twiggy.db'),
  datasetDir: path.resolve(process.cwd(), './twiggy_genie_v1'),
  orderStepSeconds: Number(process.env.ORDER_STEP_SECONDS ?? 15),
  /** Orders strictly above this amount (INR) require explicit high-value re-confirmation */
  highValueThresholdInr: 2000,
  /** How long a preview_order confirmation_id remains valid (milliseconds) */
  confirmationTtlMs: 10 * 60 * 1000, // 10 minutes
  /** Flat delivery fee & GST assumptions (transparent and documented) */
  deliveryFeeInr: 35,
  gstRate: 0.05,
};

export function hasRealGeminiKey(): boolean {
  const key = config.geminiApiKey.trim();
  return key.length > 10 && !key.includes('PASTE_YOUR') && !key.includes('your-gemini');
}
