# Phase 3: Order Management

## What we built

This phase adds order creation, order retrieval, safe repeat requests, order status changes, and a record of each status change. The API uses the existing JWT authentication, role middleware, PostgreSQL pool, and JSON error handler.

Payments and dispatch are not part of this phase. A restaurant must already have a profile and menu items in the database before a customer can place an order. The application does not seed real restaurant or menu data.

## Order database schema

The `002_create_orders.sql` migration adds these related tables:

- **restaurants** — a restaurant profile tied to a user whose role is `restaurant`.
- **menu_items** — active/inactive menu items owned by a restaurant, with a database price.
- **orders** — customer, restaurant, status, total, idempotency key, request hash, and timestamps.
- **order_items** — one row per item, with a snapshot of its name and price, quantity, and line total.
- **order_events** — append-only records of status changes, including the previous status, new status, actor, optional reason, and time.

Order items keep a price/name snapshot because the menu might change later. Old order details should still describe what was purchased at the time. The restaurant and menu tables provide the data needed to validate a requested order; they are not populated with pretend production records.

## Idempotency: safely retrying a request

An `Idempotency-Key` is a client-generated label for one order attempt. If a network timeout makes a client unsure whether the server received the request, it can retry with the **same key and same order**.

The server scopes that key to the customer and stores a hash of the normalized restaurant and items. A unique database constraint ensures concurrent requests cannot create two orders for the same customer/key:

- Same key and same order: return the original order ID and summary.
- Same key and a different order: return `409 IDEMPOTENCY_KEY_REUSED`.

The database constraint is important. A preliminary “does this key exist?” query alone would not prevent two simultaneous requests from both seeing no row.

## PostgreSQL transactions

Order creation uses one transaction for the order row, its item snapshots, and the initial `PLACED` event. If any insert fails, the transaction is rolled back, so the database does not keep a partial order.

Status changes also lock the order row, update its status, and insert its history event in one transaction. Two competing status requests cannot both act on an outdated status.

### ACID in simple terms

- **Atomicity:** all related writes happen, or none do. An order cannot be saved without its items and initial event.
- **Consistency:** database constraints and application rules keep data valid, such as allowed roles, positive quantities, and unique customer/idempotency-key pairs.
- **Isolation:** transactions do not make competing requests treat the same order as if each were the only request. Row locks serialize status changes.
- **Durability:** after PostgreSQL commits a transaction, its result is stored by the database and remains available after the request finishes.

## Order totals and items

The client sends menu item IDs and quantities, not trusted prices. The server loads active items for the specified restaurant and calculates the total from their database prices. A client may include `total`; if it does, the server checks that it matches. Amounts are compared in integer cents to avoid floating-point rounding in price calculations.

## State machine and cancellation

An order moves forward one step at a time:

```text
PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED
```

`CANCELLED` is a terminal state. An illegal jump, such as `PLACED → READY`, is rejected with `409 INVALID_STATUS_TRANSITION`; it does not change the order or add an event.

Phase 3 uses these permissions:

- A restaurant may accept its own order and mark it ready.
- An admin may advance any order by one legal step. Since rider assignment is not implemented yet, admin authorization is used for `PICKED_UP` and `DELIVERED`.
- The customer who placed an order may cancel it only while it is `PLACED`.
- The owning restaurant or an admin may cancel it while it is `PLACED`, `ACCEPTED`, or `READY`.
- A cancellation requires a reason. No one can cancel after `PICKED_UP` or `DELIVERED`.

Every successful change, including cancellation, adds an `order_events` row within the same transaction. The first event records `NULL → PLACED`.

## API examples

The IDs below are placeholders; the application does not create restaurant/menu data automatically.

### Create an order

`POST /api/orders`

Headers:

```text
Authorization: Bearer <customer-jwt>
Idempotency-Key: <unique-key-for-this-order-attempt>
```

Request:

```json
{
  "restaurant_id": "<restaurant-user-uuid>",
  "items": [
    { "menu_item_id": "<menu-item-uuid>", "quantity": 2 }
  ],
  "total": 20.5
}
```

`total` is optional. When supplied, it must match the server's database-price calculation.

Response (`201 Created`):

```json
{
  "id": "<order-uuid>",
  "status": "PLACED",
  "total": 20.5
}
```

### Retrieve an order

`GET /api/orders/<order-uuid>`

The customer who owns the order, its restaurant, or an admin may read it.

Response (`200 OK`):

```json
{
  "id": "<order-uuid>",
  "status": "PLACED",
  "total": 20.5,
  "customer_id": "<customer-uuid>",
  "restaurant_id": "<restaurant-user-uuid>",
  "created_at": "<timestamp>",
  "updated_at": "<timestamp>",
  "items": [
    {
      "id": "<order-item-uuid>",
      "menu_item_id": "<menu-item-uuid>",
      "name": "<snapshot-name>",
      "unit_price": 10.25,
      "quantity": 2,
      "line_total": 20.5
    }
  ]
}
```

### Change an order status

`POST /api/orders/<order-uuid>/status`

Restaurant/admin status request:

```json
{ "status": "ACCEPTED" }
```

Cancellation request:

```json
{ "status": "CANCELLED", "reason": "Customer changed their mind" }
```

Successful updates return the order summary (`id`, `status`, and `total`). An authenticated account without permission receives `403 FORBIDDEN`; an unauthenticated request receives `401`.

## Important files

- `src/db/migrations/002_create_orders.sql` — order, item, event, restaurant-profile, and menu-item tables.
- `src/db/run-migrations.js` — runs ordered SQL migrations once and records their versions.
- `scripts/migrate.js` — applies pending migrations to `DATABASE_URL`.
- `src/modules/orders/routes.js` — mounts order HTTP endpoints and authentication/role checks.
- `src/modules/orders/validation.js` — validates IDs, request contents, idempotency keys, statuses, and cancellation reasons.
- `src/modules/orders/money.js` — converts amounts to/from integer cents.
- `src/modules/orders/service.js` — parameterized queries, transactions, idempotency, access checks, status rules, and event history.
- `tests/orders.test.js` — creates disposable users, restaurant profiles, and menu items in the test database, then removes test data.
- `src/app.js` — mounts `/api/orders` without changing `/health` or `/api/auth`.

## Interview questions and answers

**Why use an idempotency key?**  
It lets a client safely retry after a timeout without creating another order. PostgreSQL's unique constraint protects against simultaneous retries too.

**Why is order creation a transaction?**  
The order, its item snapshots, and its initial history event are one logical operation. A failure at any point rolls back all of them.

**Why calculate the total on the server?**  
The server reads current menu prices from PostgreSQL. It does not trust a client to choose its own price.

**How do you stop two status requests from racing?**  
The service selects the order `FOR UPDATE`, checks its current status, then writes the new status and event before committing.

**Why keep an event table if `orders.status` already exists?**  
`orders.status` answers “what is the status now?” The event rows answer “how did it get there, and who changed it?”

## Running migrations and tests

```powershell
npm run db:migrate
npm test
```

The test runner uses `TEST_DATABASE_URL`, applies pending migrations there, and removes its `phase2-test-*` and `phase3-test-*` fixture users and related orders. It does not use the application database URL for test records.
