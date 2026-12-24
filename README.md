# Tomato Live

A high-concurrency food-delivery order dispatch and live tracking backend built with **Node.js 20, TypeScript, Fastify, PostgreSQL, Redis, BullMQ, Zod, JWT, and Vitest**.

Interactive OpenAPI documentation is served at **`/docs`** (JSON schema at `/docs/json`).

---

## Architecture

```mermaid
flowchart LR
    C[Customer / Restaurant / Rider Clients] -->|HTTP + SSE| API[Fastify API Server]
    PG_PAY[Payment Provider] -->|HMAC Webhook| API

    API -->|Orders, Events, Offers, Payments| PG[(PostgreSQL)]
    API -->|GEOADD / LastSeen / Active Cache| REDIS[(Redis)]
    API -->|Enqueue READY Jobs| BULL[BullMQ Queues]
    API <-->|Pub/Sub order:track:*| REDIS

    BULL --> WORKER[Dispatch Worker Process]
    WORKER -->|GEOSEARCH nearest riders| REDIS
    WORKER -->|Atomic FOR UPDATE tx + partial unique index| PG
    WORKER -->|Schedule 30s offer expiry| BULL
    WORKER -->|Sweeper: offline >60s & Reconciler| PG
    WORKER -->|Sweeper: ZREM GEO| REDIS

    API -.->|Tool Calling / Fallback| AI[Anthropic API]
```

Both `api` (`dist/server.js`) and `worker` (`dist/worker.js`) run as separate processes from the same codebase. **Dispatch never runs inside an HTTP request.**

---

## Modules

| Module | Responsibility |
| --- | --- |
| `src/modules/auth` | JWT signing/verification, Bearer auth middleware, role guards |
| `src/modules/orders` | Idempotent creation (`UNIQUE + ON CONFLICT`), single state transition table, `order_events` audit log |
| `src/modules/riders` | High-throughput Redis GEO location pings, `riders:last_seen` sorted set, offline sweeper |
| `src/modules/dispatch` | BullMQ queues/workers, surge-aware radius expansion, batching boost, atomic offer reservation/accept, delayed expiry, crash reconciler |
| `src/modules/tracking` | Redis pub/sub fanout, SSE stream with 15s heartbeat, haversine ETA |
| `src/modules/payments` | Raw-body HMAC-SHA256 verification (`timingSafeEqual`), 5-min replay protection, idempotent `payments_events` |
| `src/modules/support` | Anthropic tool-calling assistant (with deterministic fallback), tool-layer ownership checks, rule-based delay classifier |
| `src/modules/eval` | Bulk actor provisioning hook gated by `EVAL_ENABLED=true` |

---

## Quick Start (Docker Compose)

1. Copy environment config (optional; Compose has working defaults):
   ```bash
   cp .env.example .env
   ```
2. Start PostgreSQL, Redis, migrations, API server, and dispatch worker with one command:
   ```bash
   docker compose up --build
   ```
3. Verify:
   - Health check: `http://localhost:3000/health`
   - OpenAPI Docs: `http://localhost:3000/docs`

---

## Running Locally (Development)

```bash
npm install
# Start Postgres & Redis via Docker
docker compose up -d postgres redis
# Apply SQL migrations
npm run migrate
# Terminal 1: API
npm run dev
# Terminal 2: Dispatch worker
npm run dev:worker
```

---

## Running Tests & Simulator

Ensure PostgreSQL and Redis are running (matching `DATABASE_URL` and `REDIS_URL`), then:

```bash
# Run unit + integration + G1 concurrency race tests
npm test
```

The race suite (`tests/dispatch-races.test.ts`) verifies:
- **50 parallel dispatch workers** for 1 order → **exact 1 live offer**
- **20 parallel accepts** for 1 offer → **exact 1 success**, 19 return `409 OFFER_EXPIRED`
- **Capacity-2 rider** offered 5 orders concurrently → **at most 2 offers**
- **Late accept** after expiry → `409 OFFER_EXPIRED` with zero mutation
- **20 parallel idempotent creates** with same `Idempotency-Key` → **exact 1 order**
- **Crash recovery**: reconciler expires overdue offers and re-dispatches stuck `READY` orders

Run the **G2 simulator** (100 moving riders pinging every 5s + 300 orders over 2 minutes against the live API + worker):

```bash
EVAL_ENABLED=true API_URL=http://localhost:3000 npm run simulate
```

---

## API Overview

All errors use one consistent JSON envelope:

```json
{
  "error": {
    "code": "OFFER_EXPIRED",
    "message": "Offer has expired or order is no longer available for assignment",
    "details": {}
  }
}
```

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/orders` | customer/admin | Requires `Idempotency-Key` header |
| `GET` | `/api/orders/:id` | owner/admin | Always includes `id`, `status`, `total` |
| `POST` | `/api/orders/:id/status` | role-scoped | Enforces state machine & payment gate |
| `GET` | `/api/orders/:id/track` | customer/admin | Server-Sent Events (SSE) |
| `POST` | `/api/riders/:id/location` | rider/admin | Redis `GEOADD` + `ZADD` (not Postgres) |
| `GET` | `/api/riders/:id/offers` | rider/admin | Returns `{"offers":[{"offer_id","order_id",...}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | rider/admin | Atomic accept; late → `409 OFFER_EXPIRED` |
| `POST` | `/api/riders/:id/offers/:offerId/decline` | rider/admin | Declines offer and immediately re-dispatches |
| `POST` | `/api/payments/webhook` | `X-Signature` | Raw-body HMAC-SHA256 + 5-min replay check |
| `POST` | `/api/support/ask` | customer/admin | LLM tool-calling or deterministic fallback |
| `GET` | `/api/admin/delays` | admin | Rule-based delay classification report |
| `POST` | `/api/eval/actors` | `EVAL_ENABLED=true` | Bulk test actors + Redis GEO seeding |
| `GET` | `/docs` | public | Swagger UI |

---

## SSE Live Tracking (`GET /api/orders/:id/track`)

Connect with `Authorization: Bearer <customer_or_admin_jwt>` (or `?token=<jwt>` for browser `EventSource`).

Backed by **Redis Pub/Sub** (`order:track:<orderId>`), so horizontal scaling across multiple API instances works seamlessly. The server sends a `: heartbeat` comment every 15 seconds.

### Event Types

- **`snapshot`** (sent immediately on connect)
  ```
  event: snapshot
  data: {"order":{"id":"...","status":"READY","total":25.5,"rider_id":"..."},"rider_location":{"lat":12.9716,"lng":77.5946,"speed":22,"timestamp":"..."},"eta":{"eta_seconds":210,"distance_km":0.4,"target":"restaurant","eta_at":"..."},"timestamp":"..."}
  ```
- **`status_change`**
  ```
  event: status_change
  data: {"order_id":"...","from_status":"READY","status":"PICKED_UP","rider_id":"...","payment_status":"SUCCEEDED","timestamp":"..."}
  ```
- **`rider_location`**
  ```
  event: rider_location
  data: {"order_id":"...","rider_id":"...","lat":12.975,"lng":77.598,"heading":90,"speed":24,"timestamp":"..."}
  ```
- **`eta_update`**
  ```
  event: eta_update
  data: {"order_id":"...","eta_seconds":380,"eta_at":"...","distance_km":1.85,"target":"customer","speed_kmh":22.4,"buffer_seconds":120,"timestamp":"..."}
  ```

---

## Design Questions

### 1. How is double assignment prevented?

Defense in depth across three layers:
1. **Strict row locking order (`orders` → `riders` → `offers`)**: Every dispatch reservation locks the order row with `FOR UPDATE SKIP LOCKED` (so concurrent workers immediately skip orders already being dispatched), then locks the single candidate rider row with `FOR UPDATE` (serializing capacity checks `(active_orders + pending_offers) < capacity`). Because no transaction ever holds more than one order lock or more than one rider lock, deadlocks are structurally impossible.
2. **Database-level partial unique index**:
   ```sql
   CREATE UNIQUE INDEX uq_offers_one_live_per_order
     ON offers (order_id)
     WHERE status IN ('PENDING', 'ACCEPTED');
   ```
   Even under arbitrary application bugs or race conditions, PostgreSQL physically forbids more than one live or accepted offer per order.
3. **Atomic acceptance**: `POST /api/riders/:id/offers/:offerId/accept` locks the order, rider, and offer in the same order and verifies `offer.status = 'PENDING'`, `expires_at > NOW()`, `order.status = 'READY'`, and `order.rider_id IS NULL` before updating both rows in a single transaction.

### 2. What happens when a rider accepts after the timeout?

The accept transaction checks `expires_at <= NOW()` and `offer.status !== 'PENDING'` inside Postgres using database time. If the offer has timed out (whether or not the delayed expiry worker has run yet), or if the order was cancelled or assigned elsewhere, the endpoint returns **HTTP `409` with error code `OFFER_EXPIRED` and mutates nothing**. Meanwhile, the delayed BullMQ expiry job (and the periodic reconciler as a crash-safety net) marks the offer `EXPIRED`, frees the rider's slot, and re-enqueues dispatch for the next nearest rider while skipping riders who already declined or expired for that order.

### 3. How do location writes scale?

At 50,000 orders/day with riders pinging every 5 seconds, writing every GPS ping to PostgreSQL would create unnecessary write amplification, WAL bloat, and row-lock contention. Instead:
- Hot-path pings write **exclusively to Redis** in one pipelined round-trip: `GEOADD riders:geo`, `ZADD riders:last_seen`, and `HSET rider:meta:<id>`.
- PostgreSQL is updated **only on rare state transitions** (`OFFLINE` → `ONLINE` when a rider comes online, and `ONLINE` → `OFFLINE` when the background sweeper removes riders silent for >60 seconds).
- Each rider's active assigned order IDs are cached in a Redis Set (`rider:active_orders:<riderId>`), so pings publish `rider_location` and recalculated `eta_update` events straight to Redis Pub/Sub without scanning Postgres.

---

## Deployment (Free Tier: Render / Railway / Fly.io)

### Environment Variables

Set these on both the **API** and **Worker** services:

| Variable | Description |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Managed PostgreSQL connection string |
| `REDIS_URL` | Managed Redis connection string (e.g. Upstash / Render Redis / Railway Redis) |
| `JWT_SECRET` | Strong random secret (≥32 chars) |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` (or provider webhook secret) |
| `EVAL_ENABLED` | `true` for grading/staging, `false` in production |
| `ANTHROPIC_API_KEY` | Optional; if omitted, support uses deterministic DB-grounded fallback |
| `ANTHROPIC_MODEL` | Optional (default `claude-sonnet-4-20250514`) |

### Option A: Render
1. Provision a free **PostgreSQL** database and a **Redis** (Key Value) instance.
2. Create **Web Service** (`api`) from this GitHub repo using the `Dockerfile`:
   - Start command: `sh -c "node dist/db/migrate.js && node dist/server.js"`
   - Health check path: `/health`
3. Create **Background Worker** (`worker`) from the same repo & `Dockerfile`:
   - Start command: `node dist/worker.js`
4. Attach the environment variables above to both services.

### Option B: Railway
1. Create a new project from this GitHub repo and add **PostgreSQL** and **Redis** plugins.
2. Configure the primary service (`api`) with start command `sh -c "node dist/db/migrate.js && node dist/server.js"` and attach `DATABASE_URL` / `REDIS_URL` references.
3. Duplicate the service for `worker` with start command `node dist/worker.js`.

### Option C: Fly.io
1. Run `fly launch --no-deploy` and provision Postgres (`fly mpg create` or Neon) + Redis (Upstash).
2. Set secrets with `fly secrets set DATABASE_URL=... REDIS_URL=... JWT_SECRET=... WEBHOOK_SECRET=whsec_aiopen_r2_test`.
3. Define two process groups in `fly.toml` (`app = "sh -c 'node dist/db/migrate.js && node dist/server.js'"` and `worker = "node dist/worker.js"`) and run `fly deploy`.
