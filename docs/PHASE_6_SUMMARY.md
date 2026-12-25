# Phase 6: Rider Dispatch Engine

## What dispatch means here

Dispatch is the process of finding a nearby available rider for a food order that is ready for pickup. This phase begins dispatch after a restaurant moves an order to `READY`. The system creates one rider offer at a time, starting with the nearest eligible rider. The rider has 30 seconds by default to accept or reject it.

This phase does not implement live customer tracking, batching, or surge pricing.

## Why dispatch is asynchronous

The order-status HTTP request should not wait while the system searches for riders or waits for an offer response. When `READY` is committed, the request writes a dispatch task to PostgreSQL and publishes it to BullMQ. A separate worker selects riders and creates an offer. The API waits only for the queue publication attempt, not for assignment or rider acceptance.

The transactional outbox closes an important gap: the READY status and its dispatch task are written in the same PostgreSQL transaction. If Redis is unavailable at that moment, the task stays in the outbox, and the running application's relay retries publication. If the process restarts, the relay reads the same pending task again.

## BullMQ concepts

- A **queue** is a Redis-backed list of work to do. This application reuses the existing BullMQ queue.
- A **job** is one unit of work, such as `dispatch-order` or `expire-offer`.
- A **worker** consumes jobs and performs the database work outside the HTTP request.
- **Retries** let BullMQ run a failed job again. Dispatch jobs have five attempts with exponential backoff.
- A **delayed job** is stored in Redis until its due time. An offer-expiry job is scheduled for the offer's expiration time.
- The **outbox relay** publishes tasks that were committed in PostgreSQL but not yet marked as published to BullMQ.

BullMQ helps schedule and retry work, but it is not the source of truth for whether an order is assigned. Assignment and offers are checked and written in PostgreSQL transactions.

## READY-to-dispatch request and job flow

1. A restaurant calls `POST /api/orders/<id>/status` with `{ "status": "READY" }`.
2. The existing order state machine locks the order row and validates the transition.
3. In the same transaction, PostgreSQL changes the status to `READY`, sets dispatch state to `SEARCHING`, records the order event, and inserts one outbox task.
4. After commit, the API publishes the task to BullMQ and returns the order response. A deterministic BullMQ job ID helps coalesce duplicate publication attempts.
5. A dispatch worker reads the restaurant coordinates and asks the existing `findNearbyRiders(latitude, longitude, radiusMeters)` service for nearest-first, online riders.
6. That shared Phase 5 service filters out riders whose profile is not `AVAILABLE` or whose active assigned-order count has reached capacity.
7. The worker locks the order row, confirms it is still `READY` and unassigned, and checks that no pending offer already exists. It creates an offer for the nearest rider not previously offered this order.
8. The offer and its delayed expiry task are committed together. The outbox relay publishes the expiry job.
9. If the rider accepts, rejects, or does not respond by expiry, PostgreSQL records that outcome. Rejection or expiry creates a new dispatch task for the next eligible rider.
10. When no new eligible rider remains, the order's dispatch state becomes `NO_RIDERS`; the task is consumed rather than retried forever.

Restaurant coordinates are nullable in the existing restaurant model, so they must be provisioned before dispatch can find nearby riders. If coordinates are missing for a READY order, the worker fails the job with a clear error and BullMQ applies its bounded retry policy. This phase does not add a restaurant-location administration API.

## Offers and expiration

`rider_offers` stores the order, rider, offer status, expiration, and response time. Statuses are `PENDING`, `ACCEPTED`, `EXPIRED`, and `REJECTED`.

PostgreSQL has a partial unique index allowing at most one `PENDING` offer for an order. It also prevents offering the same order to the same rider more than once. This gives sequential offers: the next rider is considered only after the current offer ends.

The default offer lifetime is `DISPATCH_OFFER_TTL_SECONDS=30`. The environment value is bounded from 1 to 1,800 seconds; tests use a one-second value. Acceptance checks the expiration against PostgreSQL time while holding locks. A late acceptance cannot succeed even if the delayed expiry worker has not run yet.

## PostgreSQL transactions, locks, and race conditions

### One order cannot get two riders

`orders.assigned_rider_id` stores a single rider ID for each order, and `assigned_at` records when it was assigned. The accept transaction locks the order row with `FOR UPDATE`, then checks the offer and existing assignment. A second acceptance waits for that lock and sees the first committed result; it cannot overwrite the assignment.

The rider offer's status changes to `ACCEPTED` in the same transaction as the order assignment. If either write fails, both roll back.

### Two acceptances cannot exceed rider capacity

Every acceptance locks the rider's profile row with `FOR UPDATE`. While holding that lock, the transaction counts the rider's active orders (`READY` or `PICKED_UP`) and compares the count with `riders.capacity`. Only then can it set the order's assigned rider.

If two different orders are accepted for the same rider at the same time, both transactions serialize on the same rider row. The second transaction sees the first assignment in its count and is rejected if the capacity is full. Completed or cancelled orders no longer count as active.

### Why BullMQ alone is insufficient

Queue jobs can be delivered more than once, retried, or run by multiple workers. A queue job cannot by itself guarantee the database assignment invariants. PostgreSQL row locks, the unique pending-offer index, one assignment column per order, and a transaction enforce the final result. Duplicate jobs find the existing pending offer or find that their outbox task was already consumed, then do no additional assignment.

## Rider APIs

All offer endpoints require a JWT with the `rider` role, and the rider ID in the URL must match the authenticated user.

### List active offers

`GET /api/riders/<rider-user-uuid>/offers`

Response (the required response shape):

```json
{
  "offers": [
    {
      "offer_id": "<offer-uuid>",
      "order_id": "<order-uuid>"
    }
  ]
}
```

Only pending, not-yet-expired offers are returned.

### Accept an offer

`POST /api/riders/<rider-user-uuid>/offers/<offer-uuid>/accept`

Successful response:

```json
{
  "offer_id": "<offer-uuid>",
  "order_id": "<order-uuid>",
  "status": "ACCEPTED"
}
```

Expired offers return `409 OFFER_EXPIRED`; used offers return a conflict; unavailable or full riders cannot be assigned.

### Reject an offer

`POST /api/riders/<rider-user-uuid>/offers/<offer-uuid>/reject`

This additional endpoint records a rider rejection and queues a search for the next eligible rider.

## Database changes

Migrations `005_create_dispatch.sql` and `006_validate_restaurant_coordinates.sql`:

- Adds optional latitude/longitude to `restaurants`, with coordinate checks.
- Adds `assigned_rider_id`, `assigned_at`, and `dispatch_status` to `orders`.
- Creates `rider_offers` with unique order/rider pairs and a partial unique index for one pending offer per order.
- Creates `dispatch_outbox` for durable task publication and delayed expiry tasks.
- Queues existing READY/unassigned orders when the migration is applied.
- Enforces that restaurant latitude and longitude are either both absent or both valid; the follow-up migration tightens the paired-coordinate check for databases that already applied migration 005.

Dispatch states are `NOT_STARTED`, `SEARCHING`, `OFFERED`, `ASSIGNED`, and `NO_RIDERS`.

## Worker crashes, retries, and recovery

- A crash before the outbox task reaches Redis leaves the task unpublished in PostgreSQL; the relay republishes it after restart or on its next poll.
- If BullMQ delivers a job more than once, processing is idempotent: the order lock and pending-offer constraint prevent duplicate offers, and a consumed outbox task makes a repeated job a no-op.
- If the worker throws before completing a task, BullMQ retries it up to five times with exponential delay.
- If the worker commits the offer or assignment and crashes before acknowledging the job, the retry sees the committed state and does not assign again.
- Offer expiry is a delayed BullMQ job. The expiry and next-dispatch task are committed together, so retrying the expiry work does not create multiple pending offers.
- After all eligible riders have been tried, dispatch ends in `NO_RIDERS` rather than looping indefinitely.

Repeated transient failures beyond BullMQ's five attempts leave a failed job for operational inspection. No automatic administrative retry endpoint is added in this phase.

## Important files

- `src/db/migrations/005_create_dispatch.sql` — restaurant location, order assignment, offer, and outbox schema.
- `src/modules/orders/service.js` — writes the READY dispatch task within the existing order transaction and publishes after commit.
- `src/modules/dispatch/outbox.js` — transaction-safe task creation, BullMQ publication, and the retrying outbox relay.
- `src/modules/dispatch/worker.js` — BullMQ worker startup, concurrency, and failure logging.
- `src/modules/dispatch/service.js` — nearest-rider offer creation, expiry/rejection progression, and locked offer acceptance.
- `src/modules/riders/service.js` — shared Phase 5 GEO search plus online, availability, and remaining-capacity filtering.
- `src/modules/riders/routes.js` — exact offers/list and acceptance APIs, plus rejection.
- `src/config/env.js` and `.env.example` — configurable offer TTL and location search radius.
- `src/server.js` — starts the worker and outbox relay and shuts them down gracefully.
- `tests/dispatch.test.js` — asynchronous dispatch, rider filtering, expiry, acceptance races, capacity, duplicate jobs, and retry recovery.

## Interview questions and answers

**How do you prevent double assignment?**  
The accept transaction locks the order row, checks that it is still READY and unassigned, then updates its single `assigned_rider_id` field and the offer status together. Concurrent acceptances wait and re-check committed state.

**What if two riders accept simultaneously?**  
Only one offer can be PENDING for an order. If two requests race on the same offer/order, the order row lock serializes them; the first commits and the second sees a non-pending offer or assigned order.

**What if a rider accepts after 30 seconds?**  
The acceptance transaction compares `expires_at` with PostgreSQL `NOW()`. If it is expired, it marks the offer EXPIRED, queues the next search, commits, and returns `409 OFFER_EXPIRED`.

**Why isn't BullMQ alone sufficient?**  
Redis jobs are delivery/work scheduling, not an atomic transaction with PostgreSQL order rows. Queue retries can repeat a job. The database locks, unique index, and transaction are the final authority for offer and assignment state.

**How do you prevent exceeding capacity?**  
Every assignment locks the rider's PostgreSQL profile row, counts active assigned orders, and checks that count against capacity before committing. Competing assignments to the same rider serialize on that profile lock.

**What happens if a rider rejects or ignores an offer?**  
Rejection marks it `REJECTED`; a delayed expiry job marks an ignored offer `EXPIRED`. Both enqueue a new dispatch task, which skips riders already tried for that order and selects the next eligible rider.

## Verification

```powershell
npm run db:migrate
npm test
```

The dispatch integration tests require the isolated `TEST_DATABASE_URL` and `TEST_REDIS_URL`. In the Phase 6 implementation run, dispatch migrations `005_create_dispatch` and `006_validate_restaurant_coordinates` applied, and the complete suite passed **43 tests with 0 failures and 0 skips**. Syntax checks passed for all JavaScript files.
