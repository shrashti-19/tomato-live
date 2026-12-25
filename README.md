# Tomato Live

Real-time food order dispatch and rider tracking backend.

## Local setup

Requirements: Node.js 20.6 or newer, npm, and Docker Desktop with its Linux container engine running.

1. Install the Node.js dependencies:

   ```powershell
   npm install
   ```

2. Create a local environment file:

   ```powershell
   if (-not (Test-Path .env)) { Copy-Item .env.example .env }
   ```

   The example contains local development placeholders. If `.env` already exists, keep it and add any new variables from `.env.example` rather than overwriting it. Change `POSTGRES_PASSWORD` and its matching password in `DATABASE_URL` and `TEST_DATABASE_URL` together if you change it.

3. Start PostgreSQL and Redis:

   ```powershell
   docker compose up -d
   ```

4. Create a separate database for integration tests:

   ```powershell
   docker compose exec postgres createdb -U tomato tomato_live_test
   ```

   Set `TEST_DATABASE_URL` in `.env` to that database. Use Redis database 1 for test location and queue data by setting `TEST_REDIS_URL=redis://localhost:6379/1`; tests use a separate BullMQ queue name. Generate secrets for JWT signing and payment webhook verification, then put the results in `JWT_SECRET` and `PAYMENT_WEBHOOK_SECRET`:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

   Configure the required deployment webhook secret in the hosting provider's environment settings; do not commit it to the repository.

5. Apply database migrations:

   ```powershell
   npm run db:migrate
   ```

6. Start the backend in development mode:

   ```powershell
   npm run dev
   ```

   To run without the file watcher, use `npm start`.

7. Check the API and its dependencies:

   ```powershell
   curl.exe http://localhost:3000/health
   ```

   When both dependencies are reachable, the response is:

   ```json
   {"status":"ok","checks":{"database":"ok","redis":"ok"}}
   ```

Stop the local database and Redis containers with `docker compose down`. Their data is kept in a named Docker volume.

Run the authentication, order, payment, rider, dispatch, tracking, and support tests against the separate test database and Redis database:

```powershell
npm test
```

The test runner reads `TEST_DATABASE_URL` and `TEST_REDIS_URL`; it does not use `DATABASE_URL` or the development Redis database for test records. It applies pending migrations and removes its fixture users, orders, offers, and queue jobs when finished.

## API documentation

When the backend is running, open Swagger UI at
[http://localhost:3000/docs](http://localhost:3000/docs). The machine-readable
OpenAPI 3.0.3 document is available at
[http://localhost:3000/docs/openapi.json](http://localhost:3000/docs/openapi.json).
Select **Authorize** and enter a JWT returned by `POST /api/auth/login` or the
enabled `POST /api/eval/actors` hook; Swagger UI sends it as a Bearer token.
Each operation documents its applicable role and ownership checks.

The tracking endpoint is a long-lived Server-Sent Events response. Swagger
lists the event formats but its ordinary request runner may wait rather than
display a live stream; use an SSE-capable client that can set the Bearer
Authorization header. Swagger also does not calculate payment webhook
signatures. The `X-Signature` must be HMAC-SHA256 of the timestamp, a dot, and
the exact raw request body bytes. Never put the webhook signing secret in the
documentation or a client-side request.

## Restaurant onboarding and menus

Register with `POST /api/auth/register` and `"role":"restaurant"` to create a
restaurant account and its profile atomically. The profile starts without
coordinates; configure the restaurant location before expecting nearby-rider
dispatch. Registration does not create default menu items.

Use the authenticated menu API as the owning restaurant or an admin:

- `POST /api/restaurants/:id/menu` creates an item from `name`, positive
  `price`, and optional boolean `is_active` (defaults to `true`).
- `GET /api/restaurants/:id/menu` lists active and inactive items.
- `PATCH /api/restaurants/:id/menu/:itemId` updates one or more of `name`,
  `price`, and `is_active`.
- `DELETE /api/restaurants/:id/menu/:itemId` deactivates the item without
  deleting its database row. Inactive items cannot be used in new orders.

Order items retain the menu name and price captured when the order was placed,
even if the menu entry is later changed or deactivated. The exact request,
response, validation, and authorization contracts are available in Swagger at
`/docs`.

## Evaluation actors

The contest test hook is `POST /api/eval/actors`. It is disabled unless
`EVAL_ACTORS_ENABLED=true` is explicitly set in the deployment environment.
Keep it disabled outside a controlled evaluation deployment: each request
creates database accounts and rider location entries. The endpoint has hard
limits of 100 riders, 50 restaurants, 350 customers, and 500 total actors per
request. Rider capacity must be from 1 to 10.

Example request:

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 37.7749, "lng": -122.4194 },
  "rider_capacity": 2
}
```

The response keeps the required top-level `riders`, `restaurants`, and
`customers` arrays. Every actor has an `id` and a short-lived JWT `token`;
riders also include `capacity`. Each restaurant additionally includes one
active evaluation menu item:

```json
{
  "id": "<restaurant-user-uuid>",
  "token": "<restaurant-jwt>",
  "menu_items": [
    { "id": "<menu-item-uuid>", "name": "Evaluation Meal", "price": 100 }
  ]
}
```

Use the restaurant ID as `restaurant_id` and the menu item's `id` as
`menu_item_id` in `POST /api/orders`. Generated riders have an available
profile at the requested capacity and are initialized in Redis GEO at the
requested `near` coordinates. Actor credentials are not returned; use the
JWTs in the response for API requests.

## Dispatch load simulation

The opt-in dispatch simulator runs separately from `npm test`. Create a dedicated load-test database and configure it to use a Redis database index not used by development or integration tests:

```powershell
docker compose exec postgres createdb -U tomato tomato_live_load
```

Set `LOAD_TEST_DATABASE_URL` to `tomato_live_load`, `LOAD_TEST_REDIS_URL` to `redis://localhost:6379/2`, and `LOAD_TEST_QUEUE_NAME` in `.env`. Keep the regular `DATABASE_URL`, `TEST_DATABASE_URL`, `REDIS_URL`, and `TEST_REDIS_URL` values distinct. The simulator refuses to run if its database or Redis URL matches either the development or integration-test resource.

The simulator defaults to the previous 100-rider/200-order scenario and a
180-second timeout. Bounded options support 1–100 riders, 1–1000 orders, and
1–600 seconds. Run the default benchmark or explicitly request 200 orders:

```powershell
npm run simulate:dispatch
npm run simulate:dispatch -- --riders 100 --orders 200 --timeout-seconds 180
```

Run the official 100-rider/300-order target with a two-minute total-time target:

```powershell
npm run simulate:dispatch -- --riders 100 --orders 300 --timeout-seconds 120
```

The script starts the existing Express app, BullMQ worker, and outbox relay
against the isolated resources. It drives orders through the actual order,
signed payment-webhook, status, rider-location, offer, and acceptance APIs.
Fixture actors and restaurant/menu rows are seeded directly into the isolated
load database; dispatch and assignment are never simulated or bypassed.
Since 100 riders at capacity 2 can hold at most 200 active orders, scenarios
larger than that are dispatched in capacity-sized waves. Between waves the
simulator advances the completed synthetic test orders through `PICKED_UP` and
`DELIVERED` via the authenticated status API. These are isolated benchmark
state transitions, not evidence of real-world deliveries. No assignment or
order status is written directly in SQL.

The JSON report includes expected/created/dispatched orders, assignments,
unassigned orders, duplicate accepted assignments, rider capacity violations,
READY-to-assignment latency p50/p95/p99, elapsed time, `within_120_seconds`,
and `target_met`. Latencies and outcome metrics are read from committed
database rows. The target fails if any expected order is not assigned, a
duplicate assignment or capacity violation is observed, or the configured
time budget is exceeded. Cleanup removes only run-specific fixture records,
rider locations, and its unique queue, including after errors and timeouts.

Measured local Phase 10D results (2026-12-26, Docker Compose PostgreSQL 17 and
Redis 7, one application process):

| Scenario | Created / dispatched / assigned | Unassigned | Duplicate assignments | Capacity violations | p50 / p95 / p99 | Duration | 120 s met |
|---|---:|---:|---:|---:|---|---:|---|
| 100 riders, 200 orders | 200 / 200 / 200 | 0 | 0 | 0 | 6076.6885 / 12680.982100000001 / 13898.10581 ms | 18.851 s | Yes |
| 100 riders, 300 orders | 300 / 300 / 300 | 0 | 0 | 0 | 5175.7345000000005 / 9665.74645 / 10176.7475 ms | 23.031 s | Yes |

See [docs/PHASE_10D_LOAD_TEST.md](./docs/PHASE_10D_LOAD_TEST.md) for scenario
details and metric definitions. These are local measurements, not production
performance guarantees.

Measured local baseline on 2026-12-25 (single local app process, Docker Compose PostgreSQL 17 and Redis 7): the simulator ran twice, and both runs reported **200/200 orders created and dispatched, 200 assignments, 0 unassigned, 0 duplicate assignments, and 0 rider capacity violations**. The latest run's READY-to-assignment latency was **p50 4343.939 ms, p95 8355.70075 ms, p99 8737.41221 ms**; simulation duration was **13.414 s**. This is a local result, not a production performance guarantee. The full regression suite after Phase 9 passed **59/59 tests**.

No production restaurant or menu records are seeded. Register restaurant accounts and provision active menu items through the menu API before creating orders. Newly created orders receive a mock pending payment; a restaurant cannot accept an order until a valid payment-success webhook is processed.

To simulate a successful payment for a pending order while the backend is running, use:

```powershell
npm run mock:payment -- <order-id>
```

The mock provider signs the exact webhook request bytes and sends them to the local backend. `PAYMENT_WEBHOOK_SECRET` must match the value configured by the provider.

For dispatch, provision each restaurant's `latitude` and `longitude` in its `restaurants` row. Rider offers expire after 30 seconds by default; configure `DISPATCH_OFFER_TTL_SECONDS` to adjust that operational interval.

Customers can stream their own order updates with `GET /api/orders/<order-id>/track` and `Authorization: Bearer <customer-jwt>`. The stream sends `order_snapshot`, `order_status`, `rider_location`, and `eta_update` events. The ETA is a straight-line estimate of the assigned rider's travel to the restaurant, not a road-route or customer-delivery estimate. Configure its assumed speed with `AVERAGE_TRAVEL_SPEED_KMH`.

Ask about an order with `POST /api/support/ask`, using a customer JWT and a JSON body such as:

```json
{"order_id":"<order-uuid>","question":"Where is my order?"}
```

Customers can ask only about their own orders; admins use the existing admin authorization. Support retrieves status, assignment, recent status events, latest rider location, and an ETA from the backend before answering. It never treats missing information as a fact. Delay analysis distinguishes a confirmed dispatch condition from a possible contributor and an unknown cause; the system has no configured delivery SLA.

The AI provider is optional. To enable an OpenAI-compatible chat-completions endpoint, configure `AI_PROVIDER_URL`, `AI_MODEL`, and optionally `AI_API_KEY`; `AI_TIMEOUT_MS` controls the request timeout. The provider classifies question intent only. The support service builds the answer from its verified backend facts, so provider-generated status, assignment, ETA, or explanations are never returned. The question text and configured model are sent to the provider; order IDs and retrieved order/rider data stay in the application. If configured, `AI_API_KEY` is sent only as the provider's bearer credential. With no provider or when it is unavailable, a local intent fallback still returns a safe answer from verified data.

## Phase 1–8 contents

The project includes application startup, environment configuration, PostgreSQL and Redis connections, a BullMQ queue and dispatch worker, Docker Compose services, health checks, JWT authentication, role authorization, order management, mock payment webhook processing, rider profiles, Redis GEO location tracking through `POST /api/riders/:id/location`, asynchronous READY-order dispatch with persistent rider offers, SSE order tracking, and verified-data customer support.
