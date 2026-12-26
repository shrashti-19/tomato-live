# Tomato Live

Tomato Live is a backend prototype for food-order management, asynchronous
rider dispatch, and customer tracking, built for the AccioJob India AI Contest
Round 2.

The contest problem targets dispatching 50,000 orders a day in one city:
dispatch the nearest eligible rider when food is ready, enforce assignment
and capacity guarantees, and provide live tracking. That is the problem
target, not a claim that the local simulator has validated production-scale
throughput. Deployment and production readiness must be verified separately.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system design, schema, request
flows, operational trade-offs, and detailed limitations.

## Features

- JWT authentication with customer, restaurant, rider, and admin roles.
- Transactional restaurant/rider profile creation and restaurant menu
  provisioning.
- Idempotent orders, a validated state machine, payment gating, and immutable
  order-item price/name snapshots.
- Mock payments with raw-body HMAC-signed webhooks, replay-window checks, and
  event idempotency.
- Redis GEO rider locations, 60-second online heartbeats, and PostgreSQL
  `last_seen_at` updates.
- BullMQ dispatch jobs published through a PostgreSQL transactional outbox;
  offers expire and retry with row-locked assignment/capacity checks.
- A fresh eligible rider location ping can safely requeue one nearby
  unassigned order previously marked `NO_RIDERS`.
- Customer order tracking over SSE with Redis Pub/Sub and an approximate
  rider-to-restaurant ETA.
- Backend-grounded support answers with optional AI intent classification.
- Disabled-by-default bounded evaluation actor generation, including usable
  restaurant menu item IDs.
- Interactive API documentation at `/docs`.

## Technology

Node.js `>=20.6`, Express 5, PostgreSQL 17, Redis 7, BullMQ 6, JWT, bcrypt,
Redis GEO, native Server-Sent Events, OpenAPI 3.0.3, and Swagger UI. The
application uses PostgreSQL migrations and parameterized SQL directly; it
does not use an ORM.

## Architecture

The Express API, BullMQ worker, transactional-outbox relay, and tracking
subscriber run in one Node.js application process. PostgreSQL is the durable
source of truth; Redis backs the queue, rider GEO/online state, and transient
tracking events.

```text
READY order → PostgreSQL transaction + outbox → relay → BullMQ worker → rider offer
Rider ping → Redis GEO + 60-second heartbeat → nearby rider/order recovery
Order and location events → Redis Pub/Sub → authenticated SSE customer stream
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the data model, concurrency
controls, state machine, request flows, and limitations.

## Quick start (Windows PowerShell)

Requirements: Node.js `>=20.6`, npm, Docker Desktop or a compatible Docker
Engine.

```powershell
npm install
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Set `POSTGRES_PASSWORD`, the matching password in `DATABASE_URL`,
`TEST_DATABASE_URL`, and `LOAD_TEST_DATABASE_URL`, plus independent random
values for `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET` in `.env`. `JWT_SECRET`
must be at least 32 bytes. Generate a random value with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Start PostgreSQL and Redis. PostgreSQL creates the development database from
the `POSTGRES_*` settings in `.env`:

```powershell
docker compose up -d
docker compose exec postgres createdb -U tomato tomato_live_test
npm run db:migrate
npm run dev
```

`npm start` starts without the development file watcher. The app process
starts the Express server, BullMQ dispatch worker, and outbox relay together;
there is no separate worker command. The Compose file starts only PostgreSQL
and Redis.

Check service health:

```powershell
curl.exe http://localhost:3000/health
```

Expected when PostgreSQL and Redis are available:

```json
{"status":"ok","checks":{"database":"ok","redis":"ok"}}
```

### Environment configuration

Start with [.env.example](./.env.example). Values such as
`replace_with_local_password` are placeholders; replace them with local,
isolated settings. Do not commit `.env`, real credentials, or production
connection strings.

#### Application runtime

| Variable | Required | Purpose and default |
|---|---|---|
| `NODE_ENV` | No | Runtime label; defaults to `development`. |
| `PORT` | No | HTTP listen port; defaults to `3000`, valid range `1..65535`. |
| `DATABASE_URL` | Yes | PostgreSQL connection string for the app and migration command. |
| `REDIS_URL` | Yes | Redis connection string. |
| `QUEUE_NAME` | No | BullMQ queue; defaults to `tomato-live-jobs`. |
| `JWT_SECRET` | Yes | JWT signing key; must be at least 32 bytes. |
| `PAYMENT_WEBHOOK_SECRET` | Yes | HMAC signing key for payment webhook verification. |
| `EVAL_ACTORS_ENABLED` | No | Enables `POST /api/eval/actors` only when exactly `true`; otherwise disabled. |
| `WEBHOOK_REPLAY_WINDOW_SECONDS` | No | Webhook timestamp window; defaults to `300`, valid range `1..86400`. |
| `RIDER_SEARCH_RADIUS_METERS` | No | Rider search radius; defaults to `5000`, valid range `1..100000`. |
| `DISPATCH_OFFER_TTL_SECONDS` | No | Offer lifetime; defaults to `30`, valid range `1..1800`. |
| `AVERAGE_TRAVEL_SPEED_KMH` | No | Straight-line ETA speed assumption; defaults to `20`, valid range `1..100`. |
| `AI_PROVIDER_URL` | No | Optional intent-classification provider URL; configure with `AI_MODEL`. |
| `AI_MODEL` | No | Optional provider model; configure with `AI_PROVIDER_URL`. |
| `AI_API_KEY` | No | Optional bearer credential for the configured AI provider. |
| `AI_TIMEOUT_MS` | No | Provider request timeout; defaults to `5000`, valid range `100..30000`. |

#### Docker Compose, integration tests, and simulator

| Variable | Used by | Purpose and default |
|---|---|---|
| `POSTGRES_DB` | Docker Compose | Initial database; defaults to `tomato_live`. |
| `POSTGRES_USER` | Docker Compose | Database user; defaults to `tomato`. |
| `POSTGRES_PASSWORD` | Docker Compose | Required local PostgreSQL password; set a private local value. |
| `TEST_DATABASE_URL` | Tests | Isolated integration-test PostgreSQL connection string. |
| `TEST_REDIS_URL` | Tests | Isolated test Redis connection string; the example uses database 1. |
| `TEST_QUEUE_NAME` | Tests | Test BullMQ queue; defaults to `tomato-live-test-jobs`. |
| `TEST_DISPATCH_OFFER_TTL_SECONDS` | Tests | Test-only offer lifetime override; defaults to `1`. |
| `LOAD_TEST_DATABASE_URL` | Simulator | Isolated PostgreSQL connection string; database name must contain `load`. |
| `LOAD_TEST_REDIS_URL` | Simulator | Isolated, non-default Redis database connection string. |
| `LOAD_TEST_QUEUE_NAME` | Simulator | Queue-name base; defaults to `tomato-live-load`. |
| `LOAD_TEST_RIDERS` | Simulator | Rider count; defaults to `100` (CLI option also available). |
| `LOAD_TEST_ORDERS` | Simulator | Order count; defaults to `200` (CLI option also available). |
| `LOAD_TEST_TIMEOUT_SECONDS` | Simulator | Timeout; defaults to `180` (CLI option also available). |

Tests and simulator runs must use resources separate from development. The
simulator validates resource separation and scopes cleanup to its run.

## Migrations and tests

Apply migrations to the database selected by `DATABASE_URL`:

```powershell
npm run db:migrate
```

The integration suite uses the separate `TEST_DATABASE_URL` and
`TEST_REDIS_URL` (Redis DB 1 in the example). It applies pending test
migrations and cleans up its fixtures:

```powershell
npm test
```

Latest verification recorded on **2026-12-26**: the full suite passed
**86/86 tests**, and JavaScript syntax checks passed for **69 files**.

## API overview

All API errors use:

```json
{ "error": { "code": "ERROR_CODE", "message": "Short explanation" } }
```

Protected endpoints use `Authorization: Bearer <JWT>`. Role checks are
combined with resource ownership checks; exact request/response schemas and
validation are in Swagger.

| Method and path | Access | Purpose |
|---|---|---|
| `GET /health` | Public | PostgreSQL and Redis health |
| `POST /api/auth/register` | Public; customer/restaurant/rider only | Register an account; creates the corresponding restaurant/rider profile transactionally |
| `POST /api/auth/login` | Public | Get a one-hour JWT |
| `POST /api/restaurants/:id/menu` | Owning restaurant or admin | Create menu item |
| `GET /api/restaurants/:id/menu` | Owning restaurant or admin | List menu items |
| `PATCH /api/restaurants/:id/menu/:itemId` | Owning restaurant or admin | Update menu item |
| `DELETE /api/restaurants/:id/menu/:itemId` | Owning restaurant or admin | Deactivate menu item without deleting history |
| `POST /api/orders` | Customer | Create an order; requires `Idempotency-Key` |
| `GET /api/orders/:id` | Owning customer, restaurant, or admin | Read an order |
| `POST /api/orders/:id/status` | Customer (limited cancellation), owning restaurant, or admin | Advance or cancel an order subject to the state machine |
| `GET /api/orders/:id/track` | Owning customer or admin | Subscribe to tracking events over SSE |
| `POST /api/riders/:id/location` | Own rider or admin | Ingest rider coordinates |
| `GET /api/riders/:id/offers` | Own rider | List pending, unexpired offers |
| `POST /api/riders/:id/offers/:offerId/accept` | Own rider | Accept a pending offer |
| `POST /api/riders/:id/offers/:offerId/reject` | Own rider | Reject a pending offer |
| `POST /api/payments/webhook` | Public; valid HMAC signature required | Process a mock/provider payment event |
| `POST /api/support/ask` | Customer (own order) or admin | Get a verified-data order support answer |
| `POST /api/eval/actors` | Public only when enabled | Create bounded evaluation actors and restaurant menu fixtures |
| `GET /docs` | Public | Swagger UI |
| `GET /docs/openapi.json` | Public | OpenAPI 3.0.3 document |

Order JSON responses include `id`, `status`, and `total`. Rider offer listing
uses the contract:

```json
{"offers":[{"offer_id":"...","order_id":"..."}]}
```

The order state machine is `PLACED → ACCEPTED → READY → PICKED_UP →
DELIVERED`. Acceptance requires successful payment with a matching amount.
New orders can use active menu items only; their item name and price are
snapshotted at creation.

### Swagger and interactive use

With the server running, open [http://localhost:3000/docs](http://localhost:3000/docs)
or load [http://localhost:3000/docs/openapi.json](http://localhost:3000/docs/openapi.json).
Use Swagger's **Authorize** control with a JWT from login or the enabled
evaluation hook.

Swagger's request runner is not a live SSE client and does not sign payment
webhooks. Use an SSE-capable client that can set the Bearer header for
tracking. Webhook requests must include an `X-Signature` of
`t=<unix seconds>,v1=<64-character hex HMAC-SHA256>`, calculated as
`HMAC-SHA256(secret, "<t>.<raw body>")`; the exact raw JSON bytes matter.
Never expose the webhook secret to browser code or documentation.

### Accounts and evaluation actors

There are **no seeded test logins or public admin registration endpoint**.
Create customer, restaurant, or rider accounts with
`POST /api/auth/register`, then use `POST /api/auth/login`. Admins require
trusted provisioning. For contest tests, the evaluation endpoint returns
usable JWTs directly; it does not return passwords.

Enable the hook only in a controlled environment by setting
`EVAL_ACTORS_ENABLED=true`. It is disabled by default and returns 404 when
disabled. Example PowerShell request:

```powershell
$body = @{
  riders = 2
  restaurants = 1
  customers = 1
  near = @{ lat = 37.7749; lng = -122.4194 }
  rider_capacity = 2
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Uri 'http://localhost:3000/api/eval/actors' `
  -Method Post -ContentType 'application/json' -Body $body
```

Bounds are 0–100 riders, 0–50 restaurants, 0–350 customers, 1–500 actors
total, and rider capacity 1–10. The response includes `riders`,
`restaurants`, and `customers`; each actor has an `id` and `token`, riders
also have `capacity`, and each generated restaurant includes a `menu_items`
array with usable item IDs, names, and prices. Use the returned restaurant
ID and menu item ID in `POST /api/orders`.

Generated riders are initialized near `near` and can submit location pings.
Generated restaurants start with coordinates at `near` and an active
evaluation menu item. Keep the hook disabled outside an evaluation
environment to avoid uncontrolled account and location fixture creation.

## Payments

Orders create a pending mock payment. For local testing, sign and submit a
success webhook for a pending order with:

```powershell
npm run mock:payment -- <order-id>
```

The webhook signature format is `t=<unix seconds>,v1=<hex HMAC-SHA256>` over
`<t>.<raw body>`. Timestamp replay checks and unique event IDs prevent stale
or duplicate event processing. A successful webhook does not accept the
order; the restaurant still performs the authorized `ACCEPTED` transition.

## Dispatch load simulator

Create a separate load database and Redis database (the example uses Redis
DB 2), and configure `LOAD_TEST_DATABASE_URL`, `LOAD_TEST_REDIS_URL`, and
`LOAD_TEST_QUEUE_NAME` in `.env`. The database name must contain `load`.
The simulator rejects development/test resources, creates run-specific
queues and fixtures, uses real APIs and the dispatch worker, and cleans up
only its own run.

```powershell
docker compose exec postgres createdb -U tomato tomato_live_load
npm run simulate:dispatch -- --riders 100 --orders 200 --timeout-seconds 180
npm run simulate:dispatch -- --riders 100 --orders 300 --timeout-seconds 120
```

Defaults remain 100 riders, 200 orders, and 180 seconds. Bounds are 1–100
riders, 1–1000 orders, and 1–600 seconds. The 300-order run uses two
capacity-sized waves: after the first 200 assignments, the simulator advances
those synthetic orders via the real status API before dispatching the final
100. Those benchmark lifecycle transitions are not real delivery claims.

Measured local runs (PostgreSQL 17, Redis 7, one application process):

| Scenario | Assigned | Unassigned | Duplicate assignments | Capacity violations | p50 / p95 / p99 | Duration | 120 s |
|---|---:|---:|---:|---:|---|---:|---|
| 100 riders / 200 orders | 200/200 | 0 | 0 | 0 | 6076.6885 / 12680.982100000001 / 13898.10581 ms | 18.851 s | Yes |
| 100 riders / 300 orders | 300/300 | 0 | 0 | 0 | 5175.7345000000005 / 9665.74645 / 10176.7475 ms | 23.031 s | Yes |

These are local single-process results, not production performance
guarantees. See [docs/PHASE_10D_LOAD_TEST.md](./docs/PHASE_10D_LOAD_TEST.md)
for metric definitions and run details.

## Live tracking and support

Tracking is SSE (`text/event-stream; charset=utf-8`) with an initial
`order_snapshot` and status, rider-location, and ETA events. Redis Pub/Sub is
not durable: reconnect refreshes a snapshot but does not replay missed
events. Browser `EventSource` cannot set the Bearer Authorization header.
ETA is an approximate straight-line estimate to the restaurant, not a road
route or a post-pickup customer-delivery ETA.

`POST /api/support/ask` takes `order_id` and `question`. Support calls
authorized backend tools for order status, assignment, tracking/ETA, and
recent events before answering. The optional provider classifies intent
only; the application constructs the answer from verified data. It does not
send the order ID or retrieved order/rider facts to the provider. Delay
reasons may be confirmed operational conditions, possible contributors, or
unknown; no delivery SLA is configured.

## Deployment

No live deployment URL or production availability has been independently
verified. To deploy, provision PostgreSQL and Redis, configure the required
application environment variables with platform-managed secrets, run
`npm run db:migrate` against the target database, and start the application
with `npm start`. Configure the platform's HTTP port through `PORT` and use
`GET /health` as the health check. The application process starts the API,
dispatch worker, and outbox relay together. Hosting-platform-specific setup
and availability must be confirmed in that platform.

## AI usage log

- **Development:** An AI coding assistant (Copilot SDK in VS Code) was used
  incrementally during implementation, debugging, test work, and
  documentation. The repository's code, tests, and measured simulator runs
  are the source of truth for the documented behavior.
- **Runtime:** AI is optional. When configured, the support provider receives
  the user's question and model name to classify `WHERE`, `WHY`, or `GENERAL`.
  The provider does not determine order state or generate the factual answer.
  Without it, a local keyword classifier is used.

## Feature status

- [x] JWT authentication, bcrypt password hashing, role and ownership checks.
- [x] Validated order state machine, cancellation rules, idempotent creation.
- [x] Redis GEO locations and 60-second rider online heartbeat.
- [x] Asynchronous dispatch via transactional outbox and BullMQ.
- [x] Row-locked single assignment and rider capacity enforcement.
- [x] Expiring offers, next-rider progression, and late-acceptance rejection.
- [x] Signed mock payment webhook, replay window, and duplicate-event checks.
- [x] SSE tracking and approximate ETA.
- [x] Backend-grounded support and delay-reason classification.
- [x] Transactional restaurant registration and menu management.
- [x] Bounded, disabled-by-default evaluation actor hook with usable menus.
- [x] OpenAPI/Swagger documentation at `/docs`.
- [x] 200-order and 300-order local dispatch scenarios measured.
- [ ] Production deployment URL and operational availability independently
  verified.
- [ ] Real payment processor, road-route ETA, batching, surge-aware
  assignment, rate limiting, and frontend.

## Known limitations and deployment

Redis Pub/Sub does not replay events. The ETA is approximate. Location pings
write the rider heartbeat timestamp to PostgreSQL as well as updating Redis.
Restaurant coordinates have no management endpoint and must be provisioned
operationally. Admin account creation is not public. The mock provider is not
a real payment integration. Load-test measurements are local and do not
establish production guarantees.

**Live URL:** Not verified. Add a URL only after confirming the deployed
service and required flows from an independent/incognito session.
