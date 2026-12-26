# Tomato Live Architecture

## A. Project overview

Tomato Live is a backend for food-order creation, asynchronous rider dispatch,
and customer order tracking. Its HTTP API validates and persists business
changes in PostgreSQL; Redis supports queues, rider geolocation, online
heartbeats, and transient tracking events.

Dispatch runs outside the order-status request. When an order becomes `READY`,
the same PostgreSQL transaction records the state change and a durable
dispatch-outbox task. The outbox relay publishes work to BullMQ, and a worker
searches for eligible riders and creates offers. PostgreSQL transactions and
row locks—not queue delivery semantics—protect assignments and rider capacity.

The application is a single Node.js deployable. `src/server.js` starts the
Express HTTP server, BullMQ worker, outbox relay, and tracking subscriber in
one process. PostgreSQL migrations and parameterized SQL are used directly;
there is no ORM.

## B. High-level architecture


```mermaid
flowchart LR
    Customer[Customer]
    Restaurant[Restaurant]
    Rider[Rider]

    subgraph App["Tomato Live Node.js Process"]
        API["Express API"]
        Support["Support Orchestration"]
        Tools["Order Support Tools"]
        SSE["SSE Tracking Gateway"]
        Relay["Transactional Outbox Relay"]
        Worker["BullMQ Dispatch Worker"]
    end

    PG[(PostgreSQL)]
    Redis[(Redis)]
    Queue["BullMQ Queue"]
    PubSub["Redis Pub/Sub"]
    Provider["Optional AI Intent Classifier"]
    Payment["Mock Payment Provider"]

    Customer --> API
    Restaurant --> API
    Rider --> API

    API <--> PG
    API --> Redis

    API -->|READY outbox row| PG
    PG --> Relay
    Relay --> Queue
    Queue --> Worker
    Worker --> PG
    Worker --> Redis

    Rider -->|Accept offer| API

    API -->|Location and status events| PubSub
    PubSub --> SSE
    SSE --> Customer

    Payment -->|Signed webhook| API
    API -->|Payment transaction| PG

    Customer -->|Support question| Support
    Support --> Tools
    Tools --> PG
    Tools --> Redis
    Support -->|Intent only| Provider
```

The optional provider classifies a support question; it does not supply order
status, assignment, location, or ETA facts.

## C. Technology stack

Versions below are from `package.json` and `docker-compose.yml`. Ranges use the
declared package dependency range unless the container image is pinned to a
major release.

| Technology | Declared version | Use |
|---|---:|---|
| Node.js | `>=20.6` | JavaScript runtime; ES modules and native HTTP/fetch APIs |
| Express | `^5.3.0` | HTTP routing, middleware, and API hosting |
| PostgreSQL | `postgres:17-alpine` | Durable records, constraints, transactions, and row locks |
| `pg` | `^8.23.1` | PostgreSQL pool and parameterized SQL |
| Redis | `redis:7-alpine` | BullMQ backing store, GEO coordinates, heartbeat TTLs, Pub/Sub |
| BullMQ | `^6.9.1` | Asynchronous dispatch and delayed offer-expiry jobs |
| ioredis | `^6.2.0` | Redis connections and Redis commands |
| `jsonwebtoken` | `^9.0.3` | HS256 bearer token signing and verification |
| `bcrypt` | `^6.0.0` | One-way password hashing |
| Server-Sent Events | Native Express response stream | One-way live tracking updates over HTTP |
| OpenAPI | 3.0.3 | Machine-readable API contract |
| `swagger-ui-express` | `^5.0.1` | Interactive documentation at `/docs` |
| Node test runner | Built into Node.js | Serial integration test execution |
| Supertest | `^7.3.2` | HTTP-level API tests |
| dotenv | `^18.0.10` | Local `.env` loading |

## D. Database design

Migrations `001`–`007` are the schema source of truth. SQL types and
constraints below reflect those migrations.

| Table | Important columns and relationships |
|---|---|
| `users` | `id UUID` primary key; `name`, `email`, `password_hash`, `role`, timestamps. `role` is checked against customer, restaurant, rider, and admin. A unique index on `LOWER(email)` makes email uniqueness case-insensitive. |
| `restaurants` | `id UUID` primary key and FK to `users(id)` with cascade delete; `is_active`; nullable `latitude` and `longitude`. Coordinates must be both null or both present, with latitude in Redis GEO's supported range and longitude in `[-180, 180]`. |
| `menu_items` | `id UUID` primary key; `restaurant_id` FK to restaurants with cascade delete; `name`, positive `NUMERIC(12,2)` price, `is_active`, timestamps. Indexed by `(restaurant_id, is_active)`. |
| `orders` | `id UUID` primary key; customer FK to users and restaurant FK to restaurants (both restrict deletion); `idempotency_key`, SHA-256 `request_hash`, status, positive total, timestamps. Unique `(customer_id, idempotency_key)`. Dispatch adds nullable rider FK, paired assignment timestamp, and dispatch status. |
| `order_items` | Order FK cascades on delete; menu item FK restricts deletion; `line_number`, snapshot `item_name` and `unit_price`, quantity `1..99`, positive `line_total`, timestamp. Unique `(order_id, line_number)`; indexed by order. |
| `order_events` | Identity `id` primary key; order FK cascades; nullable actor FK uses `ON DELETE SET NULL`; from/to statuses, optional reason, timestamp. Indexed by `(order_id, id)`. |
| `riders` | `user_id` primary key/FK to users with cascade delete; positive capacity (default 2); availability status; nullable `last_seen_at`; timestamps. Indexed by `(availability_status, capacity)`. |
| `rider_offers` | UUID primary key; order and rider FKs cascade; status, expiry, creation and response timestamps. Unique `(order_id, rider_id)`; partial unique index allows one pending offer per order; pending rider/expiry index supports offer listing. |
| `payments` | UUID primary key; unique order FK with cascade; positive amount, status, unique provider reference, timestamps. Exactly one payment record per order. |
| `webhook_events` | Identity primary key; unique provider `event_id`, checked event type, nullable order FK with `ON DELETE SET NULL`, processing timestamp. Indexed by `(order_id, processed_at)`. |
| `dispatch_outbox` | UUID primary key; order FK cascades; task type, optional source-offer FK, availability time, schedule version, publication and creation timestamps. Partial unique indexes deduplicate initial dispatch, retry, and expiry tasks; unpublished rows are indexed. |

Order totals are calculated from current active menu prices. `order_items`
store name and price snapshots so later menu changes do not rewrite history.
Foreign keys, check constraints, and partial unique indexes provide durable
invariants in addition to service-level validation.

```mermaid
erDiagram
  USERS ||--o| RESTAURANTS : profile
  USERS ||--o| RIDERS : profile
  USERS ||--o{ ORDERS : places
  RESTAURANTS ||--o{ MENU_ITEMS : owns
  RESTAURANTS ||--o{ ORDERS : receives
  ORDERS ||--|{ ORDER_ITEMS : contains
  MENU_ITEMS ||--o{ ORDER_ITEMS : snapshots
  ORDERS ||--o{ ORDER_EVENTS : records
  USERS o|--o{ ORDER_EVENTS : acts
  ORDERS ||--o| PAYMENTS : has
  ORDERS ||--o{ RIDER_OFFERS : offered_for
  RIDERS ||--o{ RIDER_OFFERS : receives
  ORDERS ||--o{ DISPATCH_OUTBOX : schedules
  RIDER_OFFERS o|--o{ DISPATCH_OUTBOX : schedules_expiry
  ORDERS o|--o{ WEBHOOK_EVENTS : payment_event
```

The diagram omits scalar columns and deletion policies; the table descriptions
above identify the important foreign keys and constraints.

## E. Authentication and authorization

- Passwords are hashed with bcrypt (cost factor 12); the original password is
  not stored or returned.
- Login signs an HS256 JWT containing the user's UUID as `sub` and their role.
  Tokens expire after one hour. Protected requests use
  `Authorization: Bearer <token>`.
- Supported roles are `customer`, `restaurant`, `rider`, and `admin`.
  Public registration allows customer, restaurant, or rider only. Admin
  accounts require trusted provisioning; there is no public admin-creation
  endpoint.
- Registering a restaurant or rider creates the corresponding profile in the
  same database transaction as its user row. A new restaurant has no
  coordinates by default; a new rider has default capacity 2.
- Order reads enforce customer ownership, restaurant ownership, or admin
  access. Only the owning restaurant or an admin can manage a restaurant menu.
- Riders can update their own location and view/respond to their own offers.
  Admins can update rider locations. Only a customer can create an order;
  customers and admins can use tracking and support, with customer ownership
  checked by the order service.
- API errors use one JSON shape:

  ```json
  { "error": { "code": "ERROR_CODE", "message": "Short explanation" } }
  ```

  Validation errors generally return `400`; missing/invalid authentication
  returns `401`; authenticated but unauthorized access returns `403`;
  resource conflicts return `409`; missing resources/routes return `404`.

## F. Order lifecycle

The normal state machine is:

```text
PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED
```

`CANCELLED` is terminal. A customer may cancel only while `PLACED`; the owning
restaurant or an admin may cancel while `PLACED`, `ACCEPTED`, or `READY`.
Cancellation requires a reason. No cancellation is allowed after pickup or
delivery. Other illegal transitions are rejected without changing the order.

Order creation requires an `Idempotency-Key`. The key is unique per customer;
the normalized request is hashed. Retrying the same key and payload returns
the existing order, while reusing the key with a different payload is a
conflict. The unique database constraint handles concurrent requests.

The order, item snapshots, initial event, and pending mock payment are created
transactionally. Status updates lock the order row and append an
`order_events` record in the same transaction. An order can become `ACCEPTED`
only after payment status is `SUCCEEDED` and the payment amount matches the
order total. The order JSON includes `id`, `status`, and `total`.

## G. Payment architecture

The mock provider creates a pending payment with the order and can send a
signed success or failure event. The webhook endpoint is
`POST /api/payments/webhook`; it is public but requires a valid signature.

The application captures the exact raw JSON body before the regular JSON
parser. `X-Signature` must have this format:

```text
t=<unix seconds>,v1=<64-character hex HMAC-SHA256>
```

The signature is calculated as:

```text
HMAC-SHA256(secret, "<t>.<raw body>")
```

The timestamp must be inside `WEBHOOK_REPLAY_WINDOW_SECONDS` (default 300,
bounded from 1 to 86,400 seconds). The secret is supplied through
`PAYMENT_WEBHOOK_SECRET`; no secret belongs in documentation or source
control. Signatures are compared with a timing-safe comparison.

After signature and event validation, a database transaction locks the
payment/order, checks the amount and event sequence, records the unique event
ID, and updates payment status. Duplicate events are rejected, and concurrent
duplicate handling is protected by the unique `webhook_events.event_id`
constraint. Failed or mismatched events do not authorize order acceptance.
The endpoint reports payment status; successful payment does not itself
advance the order from `PLACED`.

## H. Rider location architecture

`POST /api/riders/:id/location` accepts latitude and longitude. The rider can
update their own location; an admin can update another rider. Each accepted
ping:

1. Replaces that rider's current coordinate in a shared Redis GEO index.
2. Refreshes a rider-specific Redis online key with a 60-second TTL.
3. Updates the existing PostgreSQL rider row's `last_seen_at` and
   `updated_at`.

There is no PostgreSQL row per ping and no location-history table. The
PostgreSQL timestamp write still occurs for every accepted ping. Redis TTL is
the online/offline signal: a missing/expired heartbeat means the rider is
offline, even if an old GEO coordinate remains.

Nearby search asks Redis GEO for nearest candidates in the configured
`RIDER_SEARCH_RADIUS_METERS` (default 5,000 m, allowed range 1–100,000 m).
The application filters those candidates using fresh heartbeat presence,
`AVAILABLE` profile status, and active assigned-order count versus capacity.
Active assignments are orders in `READY` or `PICKED_UP`; stale GEO members
encountered by search are pruned.

Restaurant coordinates are nullable. A READY order without a restaurant
location cannot be dispatched. There is currently no restaurant-location
HTTP endpoint, so coordinates must be provisioned through a trusted
operational process.

## I. Dispatch architecture

```text
Restaurant marks order READY
  → PostgreSQL transaction stores status/event and dispatch_outbox task
  → outbox relay publishes a BullMQ job
  → dispatch worker searches nearest eligible riders
  → one pending rider offer is stored
  → rider accepts, rejects, or the offer expires
  → acceptance assigns once, or another dispatch task tries the next rider
```

- The READY request does not search for or assign a rider. It commits the
  outbox work with the order transition; rider selection and offer creation
  occur in the BullMQ worker.
- The running process polls the transactional outbox and publishes due tasks.
  If Redis publication is unavailable, the task remains in PostgreSQL for a
  later relay attempt. BullMQ dispatch jobs have five attempts with
  exponential backoff; the worker concurrency is five.
- The worker searches nearest-first, online riders that are available and
  have remaining capacity. It skips riders already offered that order.
- Offers expire after `DISPATCH_OFFER_TTL_SECONDS` (default 30 seconds,
  bounded from 1 to 1,800). Rejection or expiry queues another search. The
  offer-expiry worker changes the pending offer to `EXPIRED` before
  progressing.
- Acceptance locks the order, offer, and rider profile. It checks pending
  state, database expiry, current order assignment, rider online status,
  availability, and active-order capacity before writing the offer acceptance
  and order assignment in one transaction. A late acceptance returns a
  conflict and schedules the next search where appropriate.
- The order row and its single `assigned_rider_id` prevent a second rider
  assignment. The rider-profile row lock serializes competing assignments for
  that rider. The partial unique pending-offer index enforces one pending
  offer per order.
- Duplicate/retried queue jobs consult locked PostgreSQL state and consumed
  outbox rows. BullMQ schedules work; PostgreSQL is the source of truth for
  assignment and capacity.
- A successful rider location update can recover one nearby `READY`,
  unassigned `NO_RIDERS` order. The location service first uses the existing
  nearby-rider filter to confirm that the pinging rider is online, available,
  and below capacity. A coordinate-bounded query then considers only nearby
  retryable orders, excluding orders with a pending offer or a prior offer to
  that rider. The candidate is locked and rechecked; rider availability,
  heartbeat, and capacity are checked again before changing the order back to
  `SEARCHING` and inserting a new outbox task in the same transaction.
- At most one order is requeued for each eligible location update. The
  candidate query is indexed and capped at 100 rows; it does not schedule a
  timer or automatically retry an order without a new eligible rider ping.
  Concurrent pings serialize on the order row and the unique initial-task
  index prevents duplicate active outbox tasks.
- Migration `007_index_redispatch_candidates.sql` adds a coordinate index for
  restaurants and a partial restaurant/creation index for unassigned READY
  orders in `NO_RIDERS` state. Coordinates are prefiltered by a bounding box
  and checked against the configured radius before enqueue.

## J. Real-time tracking

`GET /api/orders/:id/track` is authenticated SSE. The order owner or an admin
may subscribe. It returns `Content-Type: text/event-stream; charset=utf-8`,
sends an initial `order_snapshot`, then can send `order_status`,
`rider_location`, and `eta_update` events. Subscriber failures can produce a
`tracking_error`; after Redis subscriber reconnection, open streams refresh
their snapshot. A heartbeat is sent periodically, and disconnect/shutdown
cleanup removes listeners and timers.

Order status and rider location services publish events to Redis Pub/Sub.
Each application process routes messages to its locally authorized SSE
listeners. Pub/Sub is ephemeral, not a durable event log: clients can miss
events while disconnected. Reconnect refreshes the current snapshot; it does
not replay missed intermediate events.

ETA is a Haversine straight-line distance from the online assigned rider to
the restaurant, divided by `AVERAGE_TRAVEL_SPEED_KMH` (default 20 km/h).
It is available only when the rider and restaurant coordinates are available
and the order is `READY`. It is not a road-route estimate, and the schema does
not provide customer delivery coordinates for a post-pickup ETA.

Browser `EventSource` cannot directly set a bearer-token Authorization
header. A client using this API's JWT scheme needs an SSE-capable fetch client
or another approach that preserves authorization; tokens should not be put
in query strings.

## K. AI customer support

`POST /api/support/ask` accepts an `order_id` and a customer question. The
customer can ask only about an owned order; admins may access orders under
admin authorization. Support orchestration calls backend tools for the
current order status, assignment/dispatch status, tracking information/ETA,
and recent order events.

If `AI_PROVIDER_URL` and `AI_MODEL` are configured together, the configured
provider classifies intent as `WHERE`, `WHY`, or `GENERAL`. The question text
and model are sent to that provider; order IDs and retrieved order/rider data
are not. Provider output is validated as an intent only. When the provider is
not configured, unavailable, or returns an invalid classification, a local
keyword classifier is used.

The response answer and `facts` are built from backend data, not generated
status or ETA. Delay classification distinguishes:

- **Confirmed operational condition:** a READY order whose latest dispatch
  status is `NO_RIDERS`.
- **Possible contributor:** a READY order without an assigned rider, or an
  active assigned order without fresh rider location.
- **Unknown:** the available records do not establish a cause.

These are operational signals, not proof of the sole cause of lateness. The
system has no delivery SLA. Missing information is reported as unavailable
rather than invented.

## L. Evaluation actor hook

`POST /api/eval/actors` is disabled by default and returns `404` unless
`EVAL_ACTORS_ENABLED=true`. Enable it only in a controlled evaluation
environment. Creation is bounded per request: 0–100 riders, 0–50 restaurants,
0–350 customers, 1–500 total actors, and rider capacity 1–10. Coordinates
must be valid for Redis GEO (`lat` from -85.05112878 to 85.05112878; `lng`
from -180 to 180).

The endpoint transactionally creates accounts and profiles, initializes
rider locations near `near`, and adds an active evaluation menu item to each
generated restaurant. It returns JWTs, IDs, rider capacities, and menu item
IDs. Generated restaurant menu item IDs can be submitted directly to
`POST /api/orders`. Passwords and internal database fields are not returned.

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

Each top-level array is retained. A restaurant object additionally includes
`menu_items`, for example:

```json
{
  "id": "<restaurant-user-uuid>",
  "token": "<restaurant-jwt>",
  "menu_items": [
    { "id": "<menu-item-uuid>", "name": "Evaluation Meal", "price": 100 }
  ]
}
```

## M. Restaurant and menu management

Registering with role `restaurant` creates the user and restaurant profile
transactionally. The profile starts without coordinates or menu items.

Authenticated restaurant owners and admins can:

- `POST /api/restaurants/:id/menu` — create an item.
- `GET /api/restaurants/:id/menu` — list active and inactive items.
- `PATCH /api/restaurants/:id/menu/:itemId` — update name, price, or active
  status.
- `DELETE /api/restaurants/:id/menu/:itemId` — deactivate an item.

Name, positive price, and availability are validated; price precision is at
most two decimal places. Queries are parameterized and item updates are
scoped to the restaurant, preventing cross-restaurant modifications.
Deletion is a soft deactivation (`is_active=false`); new orders cannot use
inactive items. Existing order item snapshots remain unchanged.

## N. Load testing

The opt-in simulator uses the Express app, real BullMQ worker/outbox relay,
signed payment webhook, location service, order/status APIs, offers, and
acceptance API. It uses a dedicated load-test PostgreSQL database and Redis
database, run-specific queue/fixtures, and scoped cleanup. For workloads over
the 200 active-order capacity of 100 riders at capacity 2, it runs
capacity-sized waves. Between waves, synthetic benchmark orders are advanced
through `PICKED_UP` and `DELIVERED` using the authenticated application API;
these transitions are not real delivery claims.

Measured local runs on **2026-12-26**, with Docker Compose PostgreSQL 17,
Redis 7, and one application process:

| Scenario | Created / dispatched / assigned | Unassigned | Duplicate assignments | Capacity violations | p50 | p95 | p99 | Duration | 120 s target |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 100 riders / 200 orders | 200 / 200 / 200 | 0 | 0 | 0 | 6076.6885 ms | 12680.982100000001 ms | 13898.10581 ms | 18.851 s | Met |
| 100 riders / 300 orders | 300 / 300 / 300 | 0 | 0 | 0 | 5175.7345000000005 ms | 9665.74645 ms | 10176.7475 ms | 23.031 s | Met |

These are local single-process observations, not production throughput,
latency, or availability guarantees. The timer includes migration, fixture
creation, API activity, wave transitions, and metrics collection, but excludes
cleanup. Full details are in
[`docs/PHASE_10D_LOAD_TEST.md`](./docs/PHASE_10D_LOAD_TEST.md).

## O. Trade-offs and limitations

- Redis Pub/Sub is transient. A reconnect obtains a current snapshot, not an
  event replay.
- The ETA is a straight-line rider-to-restaurant approximation using an
  assumed speed; it has no road, traffic, or customer-destination data.
- Every rider ping updates PostgreSQL `last_seen_at`/`updated_at`, in addition
  to Redis GEO and heartbeat writes. No historical ping rows are stored.
- Load numbers come from one local app process and are not production
  guarantees.
- A restaurant profile has no coordinates by default and no restaurant
  location endpoint is implemented. Operations must provision coordinates
  before dispatch.
- Admin registration is not public; admin accounts need trusted provisioning.
- Payments are mocked. No real payment processor is integrated.
- The support AI provider is optional and only classifies intent. This project
  does not include a frontend, route-planning provider, order batching, or
  surge-aware assignment. Rate limiting is not implemented.
- `EVAL_ACTORS_ENABLED` creates accounts and location fixtures and should be
  off except for controlled evaluation.
- A deployment URL and production hosting status cannot be verified from the
  repository configuration.

## P. Operational setup

### Requirements and startup

Requirements: Node.js `>=20.6`, npm, Docker Desktop (or compatible Docker
Engine), PostgreSQL 17, and Redis 7. `docker-compose.yml` starts PostgreSQL
and Redis only; the application and its dispatch worker/outbox relay run
together in the Node.js process.

From the repository root in PowerShell:

```powershell
npm install
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Set local values in `.env`, including a PostgreSQL password, `DATABASE_URL`,
`REDIS_URL`, a random `JWT_SECRET` of at least 32 bytes, and
`PAYMENT_WEBHOOK_SECRET`. Start dependencies, apply migrations, and run the
server:

```powershell
docker compose up -d
npm run db:migrate
npm run dev
```

`npm start` starts without the development file watcher. There is no separate
worker command; the HTTP server, dispatch worker, and outbox relay are started
by `src/server.js`. `GET /health` checks PostgreSQL and Redis.

### Environment variables

Runtime variables validated by `src/config/env.js`:

| Variable | Purpose and default |
|---|---|
| `NODE_ENV` | Runtime environment; defaults to `development`. |
| `PORT` | HTTP port; defaults to `3000`, allowed `1..65535`. |
| `DATABASE_URL` | Required PostgreSQL connection string for the app and migrations. |
| `REDIS_URL` | Required Redis connection string. |
| `QUEUE_NAME` | BullMQ queue; defaults to `tomato-live-jobs`. |
| `JWT_SECRET` | Required JWT signing secret, at least 32 bytes. |
| `PAYMENT_WEBHOOK_SECRET` | Required webhook HMAC secret. |
| `EVAL_ACTORS_ENABLED` | Enables actor generation only when exactly `true`; otherwise disabled. |
| `WEBHOOK_REPLAY_WINDOW_SECONDS` | Timestamp acceptance window; default `300`, range `1..86400`. |
| `RIDER_SEARCH_RADIUS_METERS` | Nearby search radius; default `5000`, range `1..100000`. |
| `DISPATCH_OFFER_TTL_SECONDS` | Offer lifetime; default `30`, range `1..1800`. |
| `AVERAGE_TRAVEL_SPEED_KMH` | ETA assumption; default `20`, range `1..100`. |
| `AI_PROVIDER_URL`, `AI_MODEL` | Optional pair for intent classification; configure both or neither. |
| `AI_API_KEY` | Optional provider bearer credential. |
| `AI_TIMEOUT_MS` | Provider timeout; default `5000`, range `100..30000`. |

`.env.example` also lists local infrastructure, test, and simulator settings:
`POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`,
`TEST_DATABASE_URL`, `TEST_REDIS_URL`, `TEST_QUEUE_NAME`,
`TEST_DISPATCH_OFFER_TTL_SECONDS`, `LOAD_TEST_DATABASE_URL`,
`LOAD_TEST_REDIS_URL`, and `LOAD_TEST_QUEUE_NAME`. The simulator additionally
accepts `LOAD_TEST_RIDERS`, `LOAD_TEST_ORDERS`, and
`LOAD_TEST_TIMEOUT_SECONDS`; command-line options are also available. Keep
development, test, and load-test PostgreSQL/Redis resources isolated. The
`.env.example` values are local placeholders, not production credentials.

### Migrations, tests, and API docs

`npm run db:migrate` applies ordered SQL files and records them in
`schema_migrations`. The integration suite uses `TEST_DATABASE_URL` and
`TEST_REDIS_URL`, applies migrations, and is configured to run serially:

```powershell
docker compose exec postgres createdb -U tomato tomato_live_test
npm test
```

Latest verification recorded on **2026-12-26**: **86 tests passed, 0 failed**;
syntax checks passed for **69 JavaScript files**.

Swagger UI is at `/docs`; its OpenAPI 3.0.3 JSON is at
`/docs/openapi.json`. The `Authorize` control accepts a bearer JWT. Swagger
does not generate webhook HMAC signatures, and its normal request runner is
not a live SSE client.

For isolated load testing, configure `LOAD_TEST_DATABASE_URL` with a
dedicated database whose name contains `load`, `LOAD_TEST_REDIS_URL` with a
non-default Redis database, and a unique `LOAD_TEST_QUEUE_NAME`. Run:

```powershell
npm run simulate:dispatch -- --riders 100 --orders 200 --timeout-seconds 180
npm run simulate:dispatch -- --riders 100 --orders 300 --timeout-seconds 120
```

The simulator rejects resources shared with development or integration tests
and cleans up only its own run fixtures and queue.
