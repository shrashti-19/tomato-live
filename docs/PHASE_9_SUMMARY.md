# Phase 9: Dispatch Reliability and Load Testing

## What changed

The dispatch implementation remains unchanged. A new integration test runs two different BullMQ job IDs for the same dispatch outbox task at the same time. It uses the real worker, then submits two simultaneous accept requests for the resulting offer. The assertions prove that one offer is created, only one accept succeeds, and the order has one assigned rider.

Existing tests remain enabled for offer expiry, late acceptance, rejection and next-rider progression, rider capacity, duplicate jobs, and a worker retry after a simulated crash.

The separate load simulator is available as:

```powershell
npm run simulate:dispatch
```

It starts an in-process HTTP server with the existing Express app, BullMQ worker, and outbox relay. It then:

1. Creates 100 rider profiles, 10 restaurants with menus, and one customer in PostgreSQL.
2. Sends rider locations through `POST /api/riders/:id/location`, including updates that move the riders.
3. Creates 200 orders through `POST /api/orders`.
4. Signs and sends real payment webhooks, then transitions orders through `ACCEPTED` and `READY` using the existing APIs.
5. Polls rider offers and accepts them through rider endpoints while the real BullMQ worker dispatches asynchronously.
6. Reads the resulting order/offer records for metrics and removes only the run's unique fixtures and queue.

Actor, restaurant, and menu fixture rows are seeded directly in the isolated load database because the project has no actor-generation or menu-provisioning API. Order/payment/status/location/offer/assignment work is not bypassed.

## Isolated infrastructure

The simulator requires a dedicated PostgreSQL database whose name includes `load` and a non-default Redis database index. It rejects URLs that point to the configured development or integration-test database.

With Docker Compose:

```powershell
docker compose up -d
docker compose exec postgres createdb -U tomato tomato_live_load
```

Configure these variables in `.env`:

```dotenv
LOAD_TEST_DATABASE_URL=postgres://tomato:<password>@localhost:5432/tomato_live_load
LOAD_TEST_REDIS_URL=redis://localhost:6379/2
LOAD_TEST_QUEUE_NAME=tomato-live-load
```

The script uses a unique queue name for each run and applies pending migrations only to the load database. It does not use `TEST_DATABASE_URL` or Redis database 1. It can run for up to three minutes waiting for assignments.

## Metrics and definitions

- **Orders created:** order rows created by successful API requests.
- **Orders dispatched:** orders for which the worker created an offer or recorded a terminal dispatch state.
- **Successful assignments:** orders with `assigned_rider_id` set.
- **Unassigned orders:** READY orders with no assigned rider.
- **Duplicate assignments:** orders with more than one accepted offer.
- **Capacity violations:** riders whose READY/PICKED_UP assigned-order count exceeds their configured capacity.
- **Dispatch latency:** `assigned_at` minus the latest READY `order_events.created_at`; p50/p95/p99 use linear interpolation over the sorted samples.
- **Simulation duration:** elapsed time from before migration/fixture setup through metrics collection; cleanup time is excluded.

The simulator exits unsuccessfully if it does not create and assign all 200 orders, leaves an order unassigned, or detects duplicate assignments/capacity violations. It prints the actual observations; it does not predict or fabricate them.

## Measured local run

Run date: **2026-12-25**. The simulator was run twice against local Docker Compose PostgreSQL 17 and Redis 7, using one application process and the default dispatch worker concurrency. Both runs created and dispatched 200 orders, assigned all 200, and reported zero unassigned orders, duplicate assignments, or capacity violations. The latest run below is a repeatable local baseline, not a production or multi-instance performance guarantee.

```text
Orders created:              200
Orders dispatched:           200
Successful assignments:      200
Unassigned orders:           0
Duplicate assignments:       0
Rider capacity violations:   0
Dispatch latency samples:    200
Dispatch latency p50:        4343.939 ms
Dispatch latency p95:        8355.70075 ms
Dispatch latency p99:        8737.41221 ms
Simulation duration:         13.414 s
```

The simulator removed all run-specific PostgreSQL users after both runs; Redis database 2 contained zero keys after each cleanup.

## Important files

- `scripts/dispatch-load-simulator.js` — isolated, API-driven load scenario, metrics, safety checks, and cleanup.
- `tests/dispatch.test.js` — concurrent duplicate-job and acceptance regression coverage, alongside existing lifecycle/retry tests.
- `package.json` — `simulate:dispatch` command.
- `.env.example` and `README.md` — dedicated load-resource configuration and run instructions/results.
- `src/modules/dispatch/service.js` and `src/modules/dispatch/worker.js` — existing dispatch implementation exercised without changes.

## Verification

- Concurrent dispatch regression: **1 passed, 0 failed**.
- Full test suite: **59 passed, 0 failed, 0 skipped**.
- JavaScript syntax checks: **54 files passed**.
- `git diff --check`: passed.
- Simulator: all **200** assignments completed, no unassigned orders, duplicate assignments, or capacity violations.
