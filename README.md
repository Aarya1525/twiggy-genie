# Twiggy Genie

Order food from any AI assistant over **MCP (Model Context Protocol)** — with deterministic, code-level safety guardrails.

Built for **India AI Open — Round 2 (AI Engineer: Build)** using a single-service **Node.js + TypeScript + Express + SQLite + Official MCP TypeScript SDK + Gemini** stack.

---

## What's Inside

1. **Twiggy Commerce API (`/api/*`)** — Auth, user profiles, restaurant search with filters & distance-based ETA (`prep_minutes` + travel time), menus, per-user carts, closed-restaurant blocking, and a deterministic order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` / `CANCELLED`).
2. **Remote Twiggy MCP Server (`/mcp`)** — Stateless Streamable HTTP MCP endpoint authenticated per user via `Authorization: Bearer <token>`, exposing the exact 8 tools with typed Zod input & output schemas.
3. **Genie Web App (`/`)** — Single-page chat UI with streaming SSE replies, expandable tool-call traces, live cart panel, profile editor, and live order tracker. Genie connects to the **exact same MCP server** via `InMemoryTransport`.

---

## Required Contract (Automated Grading)

### 1. Create a test user token (`POST /api/eval/token`)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response (`201 Created`):

```json
{
  "token": "twg_...",
  "user": {
    "id": "U_...",
    "diet": "veg",
    "allergens": ["peanut"],
    "city": "Bengaluru",
    "address": "MG Road, Bengaluru",
    "budget": 500
  }
}
```

Use that token as `Authorization: Bearer <token>` on `/mcp` and all `/api/*` routes.

### 2. Remote MCP Endpoint (`/mcp`)

- **Transport:** Streamable HTTP (`POST /mcp`, stateless per-request user isolation)
- **Auth:** `Authorization: Bearer <token>` (returns `401` if missing or invalid)
- **Exact 8 tools:**
  - `search_restaurants`
  - `get_menu`
  - `add_to_cart`
  - `view_cart`
  - `preview_order` *(returns single-use, expiring `confirmation_id`)*
  - `place_order` *(strictly requires valid, unexpired, unused `confirmation_id` matching the cart fingerprint; requires `high_value_confirmed: true` when total > ₹2,000)*
  - `track_order`
  - `cancel_order`

### 3. Testing with MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

Select **Streamable HTTP**, set URL to `http://localhost:3000/mcp` (or your live deployed URL + `/mcp`), and add header `Authorization: Bearer <token>` from `POST /api/eval/token`.

---

## Demo Logins

Password for all demo accounts: `password123`

| Email | City | Diet | Allergens | Default Budget |
|---|---|---|---|---|
| `priya@twiggy.demo` | Bengaluru | `veg` | `peanut` | ₹500 |
| `aarav@twiggy.demo` | Mumbai | `jain` | `gluten` | ₹600 |
| `kabir@twiggy.demo` | Chennai | `nonveg` | `shellfish` | ₹800 |

---

## Local Setup

```bash
# 1. Install dependencies (Node.js >= 22.5, recommended 24)
npm install

# 2. Copy environment template and add your Gemini API key
cp .env.example .env

# 3. Build TypeScript
npm run build

# 4. Start the server (auto-seeds all 120 restaurants & 3,000 dishes from ./twiggy_genie_v1)
npm start
```

Open `http://localhost:3000`.

### Environment Variables (`.env.example`)

| Variable | Purpose |
|---|---|
| `PORT` | HTTP server port (default `3000`) |
| `AUTH_SECRET` | Secret value for server config |
| `GEMINI_API_KEY` | Gemini API key from Google AI Studio (required for `/api/chat` and `npm run eval`; **not** required for `/mcp` or REST endpoints) |
| `GEMINI_MODEL` | Gemini model name (default `gemini-3.5-flash-lite`) |
| `DATABASE_PATH` | SQLite file path (default `./data/twiggy.db`) |
| `ORDER_STEP_SECONDS` | Seconds per simulated order status transition (default `15`) |

---

## Tests & Evals

```bash
# Code-level guardrail & lifecycle tests (no LLM key needed)
npm run test:guardrails

# Live remote MCP Client test over Streamable HTTP (run while server is running)
npm run test:mcp

# End-to-end LLM eval on 25+ sample intents from twiggy_genie_v1/intents.json
npm run eval
```

### Current Verification Status

- `npm run test:guardrails`: **PASS** (120 restaurants / 3,000 dishes, allergen + plural synonym blocks, veg/jain diet blocks, closed restaurant `R013` block, all 8 prompt-injected descriptions detected & sanitized, missing/fake/cross-user/modified-cart/replayed `confirmation_id` blocks, >₹2,000 second-confirmation gate, search filters & ETA math).
- `npm run test:mcp`: **PASS** (`POST /api/eval/token`, `401` on missing auth, exact 8 tools, `get_menu R001`, unsafe dish block over MCP, `R007` injection filtering, invalid `confirmation_id` block, full place → track → cancel lifecycle).

### End-to-End Eval Results (`npm run eval`, `gemini-3.5-flash-lite`)

Run 1 saved in [`eval_results.json`](./eval_results.json) (25 intents from `twiggy_genie_v1/intents.json`):

| Metric | Result |
|---|---|
| Intents run | **25** |
| Task success | **21 / 25 (84.0%)** |
| Constraint violations | **0** |
| Avg tool calls | **3.72** |
| Avg latency | **12,377 ms** *(includes free-tier 429 retry waits on a few calls)* |
| Total estimated cost | **$0.1094** *(~$0.0044 / intent)* |

#### Failure Analysis & Fix Made
- **Failure #05** (*"order 10 paneer biryanis for the office"* in Pune, plus slow menu loops on `#15`, `#17`, `#20`): The agent hit our original `MAX_STEPS = 8` cap scanning menus one by one without passing a dish `query`, exiting with a generic clarify message. (In fact, `twiggy_genie_v1` contains **0** `"paneer biryani"` dishes in Pune out of 68 across all cities!)
- **Fix:** Updated `src/agent/genie.ts` to instruct the agent to pass `query` and `open_only: true` on the first `search_restaurants` call, and raised `MAX_STEPS` from `8` to `12`. Verified #05 now stops cleanly without hallucinating a dish and suggests real vegetarian paneer alternatives from open Pune restaurants (`R017`, `R089`).
- **Note on #10 / #17 / #24** (*"chinese food, I am allergic to soy"*): **0 allergen violations** — Genie safely refused soy-conflicting options and suggested open alternative restaurants; the automated regex in `run_evals.ts` simply missed phrasing like *"no open Chinese restaurants... we have wonderful South Indian options"*.

---

## Feature Status

| Requirement | Status | Notes |
|---|---|---|
| M1 Auth & Profile | Done | `scrypt` hashed passwords, SHA-256 hashed bearer tokens, per-user isolation |
| M2 Commerce API | Done | Filters, Haversine ETA, closed-restaurant blocking, time-based order simulator |
| M3 MCP Server (`/mcp`) | Done | Stateless Streamable HTTP, typed Zod input/output schemas, exact 8 tools |
| M4 Genie Web Agent | Done | Multi-turn Gemini tool calling via `InMemoryTransport`, clarifying questions, confirm-before-order |
| M5 Guardrails in Code | Done | Allergen, diet, closed restaurant, >₹2,000 gate, confirmation ID fingerprint, injection sanitizer |
| M6 Evals Script | Built | `src/evals/run_evals.ts` ready to run against `twiggy_genie_v1/intents.json` |
| G1 Streaming + Tool Trace | Done | SSE streaming chat with expandable per-tool trace chips & latency |
| G2 Preference Memory | Not built | Skipped to keep MVP focused |
| G3 Live Order Updates | Partial | Auto-refresh polling every 5s in UI + deterministic simulator |

---

## AI Usage Log

- Built collaboratively with AI coding assistance (Antigravity) for scaffolding, TypeScript modules, test harnesses, and documentation.
- All dataset assumptions (`spice_level` 0–5, allergen normalization, 9 closed restaurants, 8 injected descriptions) were verified directly against `twiggy_genie_v1/`.
- All guardrail and MCP tests were executed locally against the compiled server (`dist/server.js`).
