# Phase 10D: 300-Order Dispatch Load Test

## Simulator configuration

The dispatch load simulator accepts bounded command-line options:

```powershell
npm run simulate:dispatch -- --riders 100 --orders 200 --timeout-seconds 180
npm run simulate:dispatch -- --riders 100 --orders 300 --timeout-seconds 120
```

Defaults remain 100 riders, 200 orders, and 180 seconds. Supported bounds are
1–100 riders, 1–1000 orders, and 1–600 seconds. Equivalent environment
variables are `LOAD_TEST_RIDERS`, `LOAD_TEST_ORDERS`, and
`LOAD_TEST_TIMEOUT_SECONDS`.

The simulator still requires an isolated `LOAD_TEST_DATABASE_URL` with
`load` in its database name and a non-default `LOAD_TEST_REDIS_URL`. It
rejects a database or Redis database that matches configured development or
integration-test resources. Every run uses a unique fixture prefix and BullMQ
queue. Cleanup targets only that run's database actors/orders, rider location
IDs, and queue.

## Capacity handling and exercised paths

The simulator exercises the existing Express app, payment webhook signing,
order status APIs, rider location service, BullMQ worker/outbox relay, offer
listing, and offer acceptance. Fixture actors and menu rows are inserted into
the isolated load database; dispatch and assignment are handled by the real
application.

With capacity 2, 100 riders can hold at most 200 active orders. For workloads
above that, the simulator runs capacity-sized waves. After a fully assigned
wave and before the next becomes READY, it uses an admin JWT and the actual
status endpoint to transition those synthetic benchmark orders from READY
through PICKED_UP to DELIVERED. These transitions only exercise isolated
simulation records and are not claims of real-world deliveries. Assignment
records are never directly changed by the simulator.

Metrics are queried from committed PostgreSQL records. Capacity is inspected
after each wave while its assignments are active, so later delivery
transitions cannot hide an observed violation. The JSON output includes order
counts, dispatches, assignments, unassigned orders, duplicate assignments,
capacity violations, READY-to-assignment latency percentiles, elapsed time,
whether 120 seconds was met, and whether the configured target was met.
Elapsed time covers migrations, fixture creation, API activity, wave
transitions, and metrics collection; cleanup is excluded. The process exits
unsuccessfully on incomplete assignment, invariant violations, or exceeding
the configured timeout.

## Measured local runs

Run date: **2026-12-26**. Both scenarios ran against local Docker Compose
PostgreSQL 17 and Redis 7 using one local application process. Results are
measured in this environment, not production guarantees.

| Metric | 100 riders / 200 orders | 100 riders / 300 orders |
|---|---:|---:|
| Timeout | 180 s | 120 s |
| Orders created | 200 | 300 |
| Orders dispatched | 200 | 300 |
| Successful assignments | 200 | 300 |
| Unassigned orders | 0 | 0 |
| Duplicate assignments | 0 | 0 |
| Rider capacity violations | 0 | 0 |
| Dispatch latency sample count | 200 | 300 |
| Dispatch latency p50 | 6076.6885 ms | 5175.7345000000005 ms |
| Dispatch latency p95 | 12680.982100000001 ms | 9665.74645 ms |
| Dispatch latency p99 | 13898.10581 ms | 10176.7475 ms |
| Total simulation duration | 18.851 s | 23.031 s |
| Within 120 seconds | Yes | Yes |
| Configured target met | Yes | Yes |

The 300-order run advanced the first 200 assigned orders through the status
API before dispatching and assigning the remaining 100. Both runs reported
zero assignment invariant violations. The isolated load database had no
run-prefixed fixture users after cleanup, and Redis database 2 had zero keys
after the measured runs.

## Verification

- 200-order scenario: **200/200 assigned**, zero unassigned, duplicate, or
  capacity-violating results.
- 300-order target: **300/300 assigned in 23.031 seconds**, zero unassigned,
  duplicate, or capacity-violating results.
- Latest full repository test run (2026-12-26): **86 passed, 0 failed**.
- Latest JavaScript syntax check: **69 files passed**.

The test and syntax results describe repository verification; they are
separate from the simulator measurements above. Simulator results are local
observations and do not establish production throughput or availability.
