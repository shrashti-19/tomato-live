import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import express from 'express';
import request from 'supertest';
import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { backgroundQueue } from '../src/infrastructure/queue.js';
import { redisConnection } from '../src/infrastructure/redis.js';
import { createDispatchWorker } from '../src/modules/dispatch/worker.js';
import { processDispatchJob } from '../src/modules/dispatch/service.js';
import {
  removeRiderLocation,
  riderOnlineKey,
} from '../src/modules/riders/location-store.js';
import { findNearbyRiders } from '../src/modules/riders/service.js';
import riderRouter from '../src/modules/riders/routes.js';
import { errorHandler } from '../src/shared/error-handler.js';
import {
  createOrderFixture,
  markPaymentSucceeded,
  placeOrder,
  tokenFor,
  updateStatus,
} from './helpers/order-api.js';
import { createRiderFixture } from './helpers/rider-api.js';

const riderTestApp = express();
riderTestApp.use(express.json());
riderTestApp.use('/api/riders', riderRouter);
riderTestApp.use(errorHandler);
const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const hasTestRedis = Boolean(process.env.TEST_REDIS_URL);
const dispatchTestOptions = {
  skip: !hasTestDatabase
    ? 'Set TEST_DATABASE_URL to run dispatch integration tests'
    : !hasTestRedis
      ? 'Set TEST_REDIS_URL to run dispatch integration tests'
      : false,
};
const orderFixtureEmails = new Set();
const riderIds = new Set();
let worker;

async function createOrder(prefix = 'phase6-test') {
  const fixture = await createOrderFixture(prefix);
  for (const user of [fixture.customer, fixture.restaurant, fixture.admin]) {
    orderFixtureEmails.add(user.id);
  }
  await pool.query(
    `UPDATE restaurants
     SET latitude = 37.7749, longitude = -122.4194
     WHERE id = $1`,
    [fixture.restaurant.id],
  );

  const created = await placeOrder(fixture);
  assert.equal(created.status, 201);
  const payment = await markPaymentSucceeded(created.body, 'phase6-test');
  assert.equal(payment.status, 200);
  const accepted = await updateStatus(created.body.id, fixture.restaurant, 'ACCEPTED');
  assert.equal(accepted.status, 200);
  return { ...fixture, order: created.body };
}

async function markOrderReady(fixture) {
  const ready = await updateStatus(fixture.order.id, fixture.restaurant, 'READY');
  assert.equal(ready.status, 200);
  return ready;
}

async function createRider(prefix = 'phase6-test') {
  const fixture = await createRiderFixture(prefix);
  riderIds.add(fixture.rider.id);
  riderIds.add(fixture.otherRider.id);
  return fixture;
}

async function updateRiderLocation(riderId, rider, latitude, longitude) {
  return request(riderTestApp)
    .post(`/api/riders/${riderId}/location`)
    .set('Authorization', `Bearer ${tokenFor(rider)}`)
    .send({ latitude, longitude });
}

async function riderOffers(rider) {
  return request(riderTestApp)
    .get(`/api/riders/${rider.id}/offers`)
    .set('Authorization', `Bearer ${tokenFor(rider)}`);
}

async function respondToOffer(rider, offerId, response = 'accept') {
  return request(riderTestApp)
    .post(`/api/riders/${rider.id}/offers/${offerId}/${response}`)
    .set('Authorization', `Bearer ${tokenFor(rider)}`);
}

async function waitFor(predicate, message, timeoutMilliseconds = 7000) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

async function startWorker(processJob = processDispatchJob) {
  worker = createDispatchWorker(processJob);
  await worker.waitUntilReady();
}

before(async () => {
  if (!hasTestDatabase) {
    return;
  }
  const client = await pool.connect();
  try {
    await runMigrations(client);
  } finally {
    client.release();
  }
  if (hasTestRedis) {
    await backgroundQueue.obliterate({ force: true });
  }
});

afterEach(async () => {
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (hasTestRedis) {
    await backgroundQueue.obliterate({ force: true });
    await Promise.all([...riderIds].map((riderId) => removeRiderLocation(riderId)));
  }
  riderIds.clear();

  if (hasTestDatabase) {
    await pool.query(
      `DELETE FROM webhook_events
       WHERE event_id LIKE 'phase6-test-%'
          OR order_id IN (
            SELECT id FROM orders
            WHERE customer_id = ANY($1::uuid[])
               OR restaurant_id = ANY($1::uuid[])
          )`,
      [[...orderFixtureEmails]],
    );
    await pool.query(
      `DELETE FROM orders
       WHERE customer_id = ANY($1::uuid[])
          OR restaurant_id = ANY($1::uuid[])`,
      [[...orderFixtureEmails]],
    );
    await pool.query(
      'DELETE FROM users WHERE id = ANY($1::uuid[]) OR email LIKE $2',
      [[...orderFixtureEmails], 'phase6-test-%@example.com'],
    );
  }
  orderFixtureEmails.clear();
});

after(async () => {
  try {
    if (hasTestRedis) {
      await backgroundQueue.close();
      await redisConnection.quit();
    } else {
      redisConnection.disconnect();
    }
  } finally {
    await pool.end();
  }
});

test('READY commits and queues dispatch without assigning inside the HTTP request', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const ready = await markOrderReady(fixture);

  assert.equal(ready.body.status, 'READY');
  const offers = await pool.query(
    'SELECT id FROM rider_offers WHERE order_id = $1',
    [fixture.order.id],
  );
  assert.equal(offers.rowCount, 0);

  const queuedJobs = await backgroundQueue.getJobs(['waiting', 'delayed']);
  const dispatchJob = queuedJobs.find((job) => job.name === 'dispatch-order');
  assert.ok(dispatchJob);
  assert.equal(typeof dispatchJob.data.taskId, 'string');
});

test('orders with no eligible online rider stop in NO_RIDERS without retrying forever', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  await startWorker();
  await markOrderReady(fixture);

  const order = await waitFor(async () => {
    const result = await pool.query(
      'SELECT dispatch_status FROM orders WHERE id = $1',
      [fixture.order.id],
    );
    return result.rows[0].dispatch_status === 'NO_RIDERS'
      ? result.rows[0]
      : null;
  }, 'the terminal no-riders dispatch state');
  assert.equal(order.dispatch_status, 'NO_RIDERS');

  const remainingTasks = await pool.query(
    'SELECT COUNT(*)::int AS count FROM dispatch_outbox WHERE order_id = $1',
    [fixture.order.id],
  );
  assert.equal(remainingTasks.rows[0].count, 0);
});

test('a later eligible rider location update redispatches a NO_RIDERS order', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  await startWorker();
  await markOrderReady(fixture);

  await waitFor(async () => {
    const result = await pool.query(
      'SELECT dispatch_status FROM orders WHERE id = $1',
      [fixture.order.id],
    );
    return result.rows[0].dispatch_status === 'NO_RIDERS';
  }, 'the initial no-riders result');

  const riders = await createRider();
  const location = await updateRiderLocation(
    riders.rider.id,
    riders.rider,
    37.7749,
    -122.4194,
  );
  assert.equal(location.status, 200);

  const offer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers.find(({ order_id }) => order_id === fixture.order.id) ?? null;
  }, 'an offer after the rider location update');
  assert.equal(offer.order_id, fixture.order.id);

  const order = await pool.query(
    'SELECT dispatch_status FROM orders WHERE id = $1',
    [fixture.order.id],
  );
  assert.equal(order.rows[0].dispatch_status, 'OFFERED');
});

test('repeated rider pings do not create duplicate tasks or offers for one order', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  await startWorker();
  await markOrderReady(fixture);
  await waitFor(async () => {
    const result = await pool.query(
      'SELECT dispatch_status FROM orders WHERE id = $1',
      [fixture.order.id],
    );
    return result.rows[0].dispatch_status === 'NO_RIDERS';
  }, 'the initial no-riders result');

  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194);
  await waitFor(async () => {
    const result = await pool.query(
      `SELECT id FROM rider_offers
       WHERE order_id = $1 AND rider_id = $2`,
      [fixture.order.id, riders.rider.id],
    );
    return result.rows[0] ?? null;
  }, 'the first offer');

  await Promise.all([
    updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194),
    updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194),
    updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194),
  ]);

  const result = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM rider_offers WHERE order_id = $1) AS offers,
       (SELECT COUNT(*)::int FROM dispatch_outbox
        WHERE order_id = $1 AND task_type = 'DISPATCH_ORDER') AS dispatch_tasks`,
    [fixture.order.id],
  );
  assert.equal(result.rows[0].offers, 1);
  assert.equal(result.rows[0].dispatch_tasks, 0);
});

test('an expired rider location is ineligible until a fresh ping refreshes it', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194);
  await redisConnection.pexpire(riderOnlineKey(riders.rider.id), 20);
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.deepEqual(await findNearbyRiders(37.7749, -122.4194, 500), []);
  await startWorker();
  await markOrderReady(fixture);
  await waitFor(async () => {
    const result = await pool.query(
      'SELECT dispatch_status FROM orders WHERE id = $1',
      [fixture.order.id],
    );
    return result.rows[0].dispatch_status === 'NO_RIDERS';
  }, 'NO_RIDERS while the rider heartbeat is expired');

  await updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194);
  const offer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers.find(({ order_id }) => order_id === fixture.order.id) ?? null;
  }, 'an offer after the rider heartbeat is refreshed');
  assert.equal(offer.order_id, fixture.order.id);
});

test('a rider location outside the search radius does not redispatch an order', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  await startWorker();
  await markOrderReady(fixture);
  await waitFor(async () => {
    const result = await pool.query(
      'SELECT dispatch_status FROM orders WHERE id = $1',
      [fixture.order.id],
    );
    return result.rows[0].dispatch_status === 'NO_RIDERS';
  }, 'the initial no-riders result');

  const riders = await createRider();
  const location = await updateRiderLocation(
    riders.rider.id,
    riders.rider,
    40.7128,
    -74.006,
  );
  assert.equal(location.status, 200);

  const result = await pool.query(
    `SELECT dispatch_status,
            (SELECT COUNT(*)::int FROM rider_offers WHERE order_id = $1) AS offers,
            (SELECT COUNT(*)::int FROM dispatch_outbox
             WHERE order_id = $1 AND task_type = 'DISPATCH_ORDER') AS tasks
     FROM orders WHERE id = $1`,
    [fixture.order.id],
  );
  assert.equal(result.rows[0].dispatch_status, 'NO_RIDERS');
  assert.equal(result.rows[0].offers, 0);
  assert.equal(result.rows[0].tasks, 0);
});

test('a rider at capacity cannot trigger redispatch', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const occupiedOrders = [await createOrder(), await createOrder()];
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194);
  await pool.query(
    `UPDATE orders
     SET status = 'PICKED_UP',
         assigned_rider_id = $1,
         assigned_at = NOW(),
         dispatch_status = 'ASSIGNED'
     WHERE id = ANY($2::uuid[])`,
    [riders.rider.id, occupiedOrders.map(({ order }) => order.id)],
  );
  await startWorker();
  await markOrderReady(fixture);
  await waitFor(async () => {
    const result = await pool.query(
      'SELECT dispatch_status FROM orders WHERE id = $1',
      [fixture.order.id],
    );
    return result.rows[0].dispatch_status === 'NO_RIDERS';
  }, 'NO_RIDERS while the rider is at capacity');

  await updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194);
  const order = await pool.query(
    `SELECT dispatch_status,
            (SELECT COUNT(*)::int FROM rider_offers WHERE order_id = $1) AS offers,
            (SELECT COUNT(*)::int FROM dispatch_outbox
             WHERE order_id = $1 AND task_type = 'DISPATCH_ORDER') AS tasks
     FROM orders WHERE id = $1`,
    [fixture.order.id],
  );
  assert.equal(order.rows[0].dispatch_status, 'NO_RIDERS');
  assert.equal(order.rows[0].offers, 0);
  assert.equal(order.rows[0].tasks, 0);
});

test('an assigned order is not redispatched by later rider pings', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194);
  await startWorker();
  await markOrderReady(fixture);

  const offer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers.find(({ order_id }) => order_id === fixture.order.id) ?? null;
  }, 'the order offer');
  assert.equal((await respondToOffer(riders.rider, offer.offer_id)).status, 200);

  await updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194);
  const result = await pool.query(
    `SELECT o.assigned_rider_id,
            (SELECT COUNT(*)::int FROM rider_offers WHERE order_id = o.id) AS offers,
            (SELECT COUNT(*)::int FROM dispatch_outbox
             WHERE order_id = o.id AND task_type = 'DISPATCH_ORDER') AS tasks
     FROM orders o
     WHERE o.id = $1`,
    [fixture.order.id],
  );
  assert.equal(result.rows[0].assigned_rider_id, riders.rider.id);
  assert.equal(result.rows[0].offers, 1);
  assert.equal(result.rows[0].tasks, 0);
});

test('concurrent eligible rider pings preserve assignment and capacity invariants', dispatchTestOptions, async () => {
  const fixtures = [await createOrder(), await createOrder()];
  await startWorker();
  await Promise.all(fixtures.map((fixture) => markOrderReady(fixture)));
  await waitFor(async () => {
    const result = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM orders
       WHERE id = ANY($1::uuid[]) AND dispatch_status = 'NO_RIDERS'`,
      [fixtures.map(({ order }) => order.id)],
    );
    return result.rows[0].count === fixtures.length;
  }, 'NO_RIDERS for both orders');

  const riders = await createRider();
  await pool.query(
    'UPDATE riders SET capacity = 1 WHERE user_id = $1',
    [riders.rider.id],
  );
  const pings = await Promise.all(Array.from({ length: 5 }, () => (
    updateRiderLocation(riders.rider.id, riders.rider, 37.7749, -122.4194)
  )));
  assert.ok(pings.every(({ status }) => status === 200));

  const offers = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers.length === fixtures.length
      ? response.body.offers
      : null;
  }, 'offers for both orders after concurrent location pings');
  assert.deepEqual(
    new Set(offers.map(({ order_id }) => order_id)),
    new Set(fixtures.map(({ order }) => order.id)),
  );
  const responses = await Promise.all(
    offers.map(({ offer_id }) => respondToOffer(riders.rider, offer_id)),
  );
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);

  const result = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM orders
        WHERE id = ANY($1::uuid[]) AND assigned_rider_id = $2) AS assignments,
       (SELECT COUNT(*)::int FROM orders
        WHERE assigned_rider_id = $2 AND status IN ('READY', 'PICKED_UP')) AS active_orders,
       (SELECT COUNT(*)::int FROM rider_offers
        WHERE order_id = ANY($1::uuid[])) AS offers`,
    [fixtures.map(({ order }) => order.id), riders.rider.id],
  );
  assert.equal(result.rows[0].assignments, 1);
  assert.equal(result.rows[0].active_orders, 1);
  assert.equal(result.rows[0].offers, 2);
});

test('restaurant dispatch coordinates must be supplied as a valid pair', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  await pool.query(
    'UPDATE restaurants SET latitude = NULL, longitude = NULL WHERE id = $1',
    [fixture.restaurant.id],
  );
  await assert.rejects(
    pool.query(
      'UPDATE restaurants SET latitude = 37.7749 WHERE id = $1',
      [fixture.restaurant.id],
    ),
    { code: '23514', constraint: 'restaurants_location_pair_check' },
  );
});

test('dispatch asynchronously offers to the nearest rider with capacity', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await updateRiderLocation(riders.otherRider.id, riders.otherRider, 37.776, -122.4194);
  await startWorker();

  await markOrderReady(fixture);
  const offers = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers.length === 1 ? response.body.offers : null;
  }, 'the first nearby rider offer');

  assert.equal(offers.length, 1);
  assert.deepEqual(Object.keys(offers[0]).sort(), ['offer_id', 'order_id']);
  const orderOffers = await pool.query(
    'SELECT rider_id FROM rider_offers WHERE order_id = $1',
    [fixture.order.id],
  );
  assert.deepEqual(orderOffers.rows.map(({ rider_id }) => rider_id), [riders.rider.id]);

  const otherRiderOffers = await riderOffers(riders.otherRider);
  assert.deepEqual(otherRiderOffers.body, { offers: [] });
});

test('unavailable, offline, and capacity-full riders are skipped', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const unavailable = await createRider();
  const offline = await createRider();
  const full = await createRider();
  const eligible = await createRider();

  await updateRiderLocation(unavailable.rider.id, unavailable.rider, 37.77491, -122.4194);
  await updateRiderLocation(full.rider.id, full.rider, 37.77492, -122.4194);
  await updateRiderLocation(eligible.rider.id, eligible.rider, 37.775, -122.4194);
  await pool.query(
    "UPDATE riders SET availability_status = 'UNAVAILABLE' WHERE user_id = $1",
    [unavailable.rider.id],
  );
  await pool.query(
    'UPDATE riders SET capacity = 1 WHERE user_id = $1',
    [full.rider.id],
  );

  const capacityOrder = await placeOrder(fixture);
  assert.equal(capacityOrder.status, 201);
  await pool.query(
    `UPDATE orders
     SET status = 'PICKED_UP',
         assigned_rider_id = $2,
         assigned_at = NOW(),
         dispatch_status = 'ASSIGNED'
     WHERE id = $1`,
    [capacityOrder.body.id, full.rider.id],
  );
  await startWorker();

  await markOrderReady(fixture);
  const offer = await waitFor(async () => {
    const response = await riderOffers(eligible.rider);
    return response.body.offers[0] ?? null;
  }, 'an offer for the nearest eligible rider');

  const assignedOffer = await pool.query(
    'SELECT rider_id FROM rider_offers WHERE id = $1',
    [offer.offer_id],
  );
  assert.equal(assignedOffer.rows[0].rider_id, eligible.rider.id);
  assert.equal((await riderOffers(unavailable.rider)).body.offers.length, 0);
  assert.equal((await riderOffers(offline.rider)).body.offers.length, 0);
  assert.equal((await riderOffers(full.rider)).body.offers.length, 0);
});

test('offer expires and the next eligible rider receives the next offer', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await updateRiderLocation(riders.otherRider.id, riders.otherRider, 37.776, -122.4194);
  await startWorker();

  await markOrderReady(fixture);
  const firstOffer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers[0] ?? null;
  }, 'the initial offer');
  const secondOffer = await waitFor(async () => {
    const response = await riderOffers(riders.otherRider);
    return response.body.offers[0] ?? null;
  }, 'the offer after expiry', 8000);

  const statuses = await pool.query(
    'SELECT rider_id, status FROM rider_offers WHERE order_id = $1 ORDER BY created_at',
    [fixture.order.id],
  );
  assert.deepEqual(
    statuses.rows.map(({ rider_id, status }) => [rider_id, status]),
    [
      [riders.rider.id, 'EXPIRED'],
      [riders.otherRider.id, 'PENDING'],
    ],
  );
  const lateAcceptance = await respondToOffer(riders.rider, firstOffer.offer_id);
  assert.equal(lateAcceptance.status, 409);
  assert.equal(lateAcceptance.body.error.code, 'OFFER_EXPIRED');
  assert.equal(secondOffer.order_id, fixture.order.id);
});

test('a rider rejection triggers the next rider offer', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await updateRiderLocation(riders.otherRider.id, riders.otherRider, 37.776, -122.4194);
  await startWorker();

  await markOrderReady(fixture);
  const firstOffer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers[0] ?? null;
  }, 'the first rider offer');
  const rejected = await respondToOffer(riders.rider, firstOffer.offer_id, 'reject');
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'REJECTED');

  const nextOffer = await waitFor(async () => {
    const response = await riderOffers(riders.otherRider);
    return response.body.offers[0] ?? null;
  }, 'the next rider offer');
  assert.equal(nextOffer.order_id, fixture.order.id);
});

test('valid acceptance assigns exactly one rider to the order', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await startWorker();

  await markOrderReady(fixture);
  const offer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers[0] ?? null;
  }, 'the rider offer');
  const accepted = await respondToOffer(riders.rider, offer.offer_id);

  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'ACCEPTED');
  const order = await pool.query(
    `SELECT assigned_rider_id, dispatch_status
     FROM orders
     WHERE id = $1`,
    [fixture.order.id],
  );
  assert.equal(order.rows[0].assigned_rider_id, riders.rider.id);
  assert.equal(order.rows[0].dispatch_status, 'ASSIGNED');
});

test('concurrent duplicate dispatch jobs create one offer and one assignment', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await markOrderReady(fixture);

  const originalJob = await waitFor(async () => {
    const jobs = await backgroundQueue.getJobs(['waiting', 'delayed']);
    return jobs.find((job) => job.name === 'dispatch-order') ?? null;
  }, 'the initial dispatch job');
  await backgroundQueue.add(
    'dispatch-order',
    { taskId: originalJob.data.taskId },
    { jobId: `duplicate-concurrent-${fixture.order.id}`, removeOnComplete: true },
  );
  await startWorker();

  const offer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers[0] ?? null;
  }, 'a single offer after concurrent duplicate jobs');
  const concurrentAcceptances = await Promise.all([
    respondToOffer(riders.rider, offer.offer_id),
    respondToOffer(riders.rider, offer.offer_id),
  ]);

  assert.deepEqual(
    concurrentAcceptances.map(({ status }) => status).sort(),
    [200, 409],
  );
  const offers = await pool.query(
    'SELECT status FROM rider_offers WHERE order_id = $1',
    [fixture.order.id],
  );
  const assignment = await pool.query(
    'SELECT assigned_rider_id FROM orders WHERE id = $1',
    [fixture.order.id],
  );
  assert.equal(offers.rowCount, 1);
  assert.deepEqual(offers.rows.map(({ status }) => status), ['ACCEPTED']);
  assert.equal(assignment.rows[0].assigned_rider_id, riders.rider.id);
});

test('two riders cannot accept the same order and repeat acceptance is rejected', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await updateRiderLocation(riders.otherRider.id, riders.otherRider, 37.776, -122.4194);
  await startWorker();

  await markOrderReady(fixture);
  const offer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers[0] ?? null;
  }, 'the first rider offer');
  const wrongOwner = await request(riderTestApp)
    .get(`/api/riders/${riders.rider.id}/offers`)
    .set('Authorization', `Bearer ${tokenFor(riders.otherRider)}`);
  assert.equal(wrongOwner.status, 403);
  const [first, secondRider, duplicate] = await Promise.all([
    respondToOffer(riders.rider, offer.offer_id),
    respondToOffer(riders.otherRider, offer.offer_id),
    respondToOffer(riders.rider, offer.offer_id),
  ]);

  assert.deepEqual([first.status, secondRider.status, duplicate.status].sort(), [200, 404, 409]);
  const assignments = await pool.query(
    'SELECT COUNT(*)::int AS count FROM orders WHERE id = $1 AND assigned_rider_id IS NOT NULL',
    [fixture.order.id],
  );
  assert.equal(assignments.rows[0].count, 1);
});

test('concurrent acceptances never exceed one rider capacity', dispatchTestOptions, async () => {
  const firstOrder = await createOrder();
  const secondOrder = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await pool.query('UPDATE riders SET capacity = 1 WHERE user_id = $1', [riders.rider.id]);
  await startWorker();

  await markOrderReady(firstOrder);
  await markOrderReady(secondOrder);
  const offers = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers.length === 2 ? response.body.offers : null;
  }, 'two offers for the capacity-one rider');
  const responses = await Promise.all(
    offers.map((offer) => respondToOffer(riders.rider, offer.offer_id)),
  );

  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const assignments = await pool.query(
    `SELECT COUNT(*)::int AS count
     FROM orders
     WHERE assigned_rider_id = $1
       AND status IN ('READY', 'PICKED_UP')`,
    [riders.rider.id],
  );
  assert.equal(assignments.rows[0].count, 1);
});

test('duplicate dispatch jobs are idempotent and a worker retry recovers after a crash', dispatchTestOptions, async () => {
  const fixture = await createOrder();
  const riders = await createRider();
  await updateRiderLocation(riders.rider.id, riders.rider, 37.775, -122.4194);
  await markOrderReady(fixture);
  const originalJob = await waitFor(async () => {
    const jobs = await backgroundQueue.getJobs(['waiting', 'delayed']);
    return jobs.find((job) => job.name === 'dispatch-order') ?? null;
  }, 'the original dispatch job');
  const originalTaskId = originalJob.data.taskId;
  let dispatchAttempts = 0;
  await startWorker(async (job) => {
    if (job.name === 'dispatch-order') {
      dispatchAttempts += 1;
    }
    await processDispatchJob(job);
    if (job.name === 'dispatch-order' && dispatchAttempts === 1) {
      throw new Error('Simulated worker crash after database commit');
    }
  });

  const offer = await waitFor(async () => {
    const response = await riderOffers(riders.rider);
    return response.body.offers[0] ?? null;
  }, 'recovered dispatch offer');
  await waitFor(
    async () => {
      const jobs = await backgroundQueue.getJobs(['waiting', 'delayed', 'active']);
      return dispatchAttempts >= 2 && jobs.every((job) => job.name !== 'dispatch-order');
    },
    'BullMQ retry to finish',
  );

  const duplicateTaskId = await pool.query(
    `SELECT id FROM dispatch_outbox
     WHERE order_id = $1 AND task_type = 'DISPATCH_ORDER'`,
    [fixture.order.id],
  );
  assert.equal(duplicateTaskId.rowCount, 0);
  const duplicate = await backgroundQueue.add(
    'dispatch-order',
    { taskId: originalTaskId },
    { jobId: `duplicate-${fixture.order.id}`, removeOnComplete: true },
  );
  await waitFor(() => dispatchAttempts >= 3, 'duplicate dispatch job processing');

  const count = await pool.query(
    'SELECT COUNT(*)::int AS count FROM rider_offers WHERE order_id = $1',
    [fixture.order.id],
  );
  assert.equal(count.rows[0].count, 1);
  assert.ok(offer.offer_id);
  assert.ok(dispatchAttempts >= 3);
  assert.equal(duplicate.name, 'dispatch-order');
});
