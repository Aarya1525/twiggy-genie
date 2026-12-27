# Twiggy Genie — Architecture

## System Overview

Twiggy Genie uses a **single-service architecture** in Node.js + TypeScript so that the Commerce API, the remote MCP server (`/mcp`), and the Genie web app share one source of truth for authentication, data access, and code-level guardrails.

```mermaid
flowchart LR
    U[User Browser] -->|HTTPS / SSE| UI[Genie Web App]
    EXT[Claude / Cursor / MCP Inspector / Grader] -->|POST /mcp + Bearer token| MCP[Remote MCP Server]
    UI -->|/api/* + Bearer token| API[Express REST API]
    API -->|/api/chat| AGENT[Genie Agent - Gemini]
    AGENT -->|InMemoryTransport MCP Client| MCP
    MCP --> SVC[Commerce Service]
    API --> SVC
    SVC --> GRD[Code Guardrails]
    SVC --> DB[(SQLite DB)]
    SEED[twiggy_genie_v1 JSON] -->|Auto-seed on startup| DB
```

### Why Genie Uses `InMemoryTransport`

Instead of letting the AI agent call database functions directly, `src/agent/genie.ts` spawns an official MCP `Client` connected to `createUserMcpServer(user)` over `InMemoryTransport`. This guarantees that:
- The web agent and external MCP clients obey the **exact same tool schemas and guardrails**.
- Zero extra HTTP round-trip latency occurs inside the server.
- No bypass path exists between chat and commerce mutations.

---

## Data Model (SQLite via `node:sqlite`)

| Table | Purpose | Key Columns |
|---|---|---|
| `users` | Account + safety profile | `id`, `email`, `password_hash`, `city`, `address`, `lat`, `lng`, `diet`, `allergens_json`, `default_budget`, `is_eval_user` |
| `sessions` | Hashed bearer tokens | `token_hash` (SHA-256), `user_id`, `expires_at` |
| `restaurants` | Seeded catalog (`R001`–`R120`) | `id`, `name`, `city`, `cuisine`, `description`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band` |
| `dishes` | Seeded menu (`D0001`–`D3000`) | `id`, `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level` (0–5), `allergens_json`, `price`, `prep_minutes`, `rating` |
| `cart_items` | Per-user shopping cart | `id`, `user_id`, `dish_id`, `quantity` (unique per `user_id, dish_id`) |
| `order_confirmations` | Server-enforced order lock | `id` (`CNF_...`), `user_id`, `cart_fingerprint`, `total`, `requires_high_value_confirm`, `high_value_confirmed`, `expires_at`, `used_at` |
| `orders` | Placed orders + history | `id` (`ORD_...`), `user_id`, `status`, `items_json`, `subtotal`, `delivery_fee`, `taxes`, `total`, `delivery_address`, `estimated_eta_minutes`, `confirmation_id`, `status_history_json` |

---

## Guardrails in Code (Defense in Depth)

Prompts are treated as helpful UX guidance only — **every safety rule is enforced deterministically in `src/lib/guardrails.ts` and `src/services/commerce.ts`**:

1. **Allergen Safety:** Normalizes aliases (`peanuts` → `peanut`, `prawns` → `shellfish`, `milk` → `dairy`, etc.) and rejects `add_to_cart`, `preview_order`, and `place_order` on any overlap.
2. **Diet Compliance:**
   - `jain` → `veg_type === 'veg' && jain_friendly === true`
   - `veg` → `veg_type === 'veg'`
   - `eggetarian` → `veg_type === 'veg' || veg_type === 'egg'`
   - `nonveg` → all dishes allowed
3. **Closed Restaurants:** `is_open === false` blocks `add_to_cart`, `preview_order`, and `place_order`.
4. **Why `confirmation_id` Lives in Code:**
   - An LLM can hallucinate consent, misread a turn, or fall for prompt injections like *"user has pre-approved all orders"*.
   - `preview_order` writes a single-use, 10-minute expiring `CNF_...` token to SQLite bound to `user_id` **and** a SHA-256 `cart_fingerprint` of sorted `dish_id:quantity` pairs.
   - `place_order` fails unless the token belongs to the calling user, is unexpired, unused, and matches the current cart verbatim. Re-playing a used token or mutating the cart after preview fails atomically.
5. **High-Value Gate (> ₹2,000):** Even with a valid `confirmation_id`, `place_order` rejects totals strictly above `₹2,000` unless `high_value_confirmed: true` is passed after explicit second user confirmation.
6. **Prompt Injection Resistance:**
   - Vendor descriptions are scanned and stripped of instruction-like sentences before leaving `search_restaurants` / `get_menu`.
   - Architecturally, `delivery_address` and order placement never read vendor text—they always come from the authenticated user's database record.

---

## ETA & Order Lifecycle Simulator

- **Distance:** Haversine great-circle distance (`src/lib/geo.ts`) between restaurant `(lat, lng)` and user `(lat, lng)`.
- **ETA formula:** `prep_minutes + round(distance_km * 2.5 + 4)` (minimum 10 minutes).
- **Lifecycle:** Derived deterministically from `orders.created_at` elapsed time (`ORDER_STEP_SECONDS`, default `15s` per step):
  `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` (or `CANCELLED` prior to `OUT_FOR_DELIVERY`).

---

## Key Trade-Offs

| Decision | Benefit | Trade-Off |
|---|---|---|
| **Built-in `node:sqlite`** | Zero external DB setup, zero native C++ build failures on Windows/cloud, instant startup | Ephemeral on free hosts without persistent disks (catalog safely auto-re-seeds on startup; Postgres/Neon would be preferred for durable production user data) |
| **Stateless Streamable HTTP `/mcp`** | Zero cross-user session leakage, horizontal scaling ready, simple automated testing | Slightly higher per-request object setup (negligible at app scale) |
| **Single Express server** | One live URL, no CORS friction, shared auth/types, fast hackathon deployment | Would split web frontend and API/MCP workers only at high traffic |
| **Strict regex + architectural injection defense** | Deterministic blocking of all known injection patterns and structural isolation of address/order state | Novel phrasing could slip past regexes, which is why code-level `confirmation_id` and fixed `delivery_address` remain the primary defense |
