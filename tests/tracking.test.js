import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test, { after, afterEach, before } from 'node:test';
import { app } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { backgroundQueue } from '../src/infrastructure/queue.js';
import { redisConnection } from '../src/infrastructure/redis.js';
import { calculateEta } from '../src/modules/tracking/eta.js';
import { createTrackingHub, orderTrackingChannel } from '../src/modules/tracking/hub.js';
import { trackingHub } from '../src/modules/tracking/subscriber.js';
import { removeRiderLocation } from '../src/modules/riders/location-store.js';
import {
  createOrderFixture,
  markPaymentSucceeded,
  placeOrder,
  tokenFor,
  updateStatus,
} from './helpers/order-api.js';
import { createRiderFixture } from './helpers/rider-api.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const hasTestRedis = Boolean(process.env.TEST_REDIS_URL);
const trackingTestOptions = {
  skip: !hasTestDatabase
    ? 'Set TEST_DATABASE_URL to run order tracking integration tests'
    : !hasTestRedis
      ? 'Set TEST_REDIS_URL to run order tracking integration tests'
      : false,
};
const riderIds = new Set();
const openClients = new Set();
let server;
let baseUrl;

function withTimeout(promise, timeoutMilliseconds, label) {
  let timeout;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`Timed out waiting for ${label}`)),
        timeoutMilliseconds,
      );
    }),
  ]).finally(() => clearTimeout(timeout));
}

async function createOrder(prefix = 'phase7-test') {
  const fixture = await createOrderFixture(prefix);
  await pool.query(
    'UPDATE restaurants SET latitude = 37.7749, longitude = -122.4194 WHERE id = $1',
    [fixture.restaurant.id],
  );
  const created = await placeOrder(fixture);
  assert.equal(created.status, 201);
  return { ...fixture, order: created.body };
}

async function prepareReadyOrder(fixture, riderId = null) {
  const payment = await markPaymentSucceeded(fixture.order, 'phase7-test');
  assert.equal(payment.status, 200);
  const accepted = await updateStatus(fixture.order.id, fixture.restaurant, 'ACCEPTED');
  assert.equal(accepted.status, 200);
  const ready = await updateStatus(fixture.order.id, fixture.restaurant, 'READY');
  assert.equal(ready.status, 200);
  if (riderId) {
    await pool.query(
      `UPDATE orders
       SET assigned_rider_id = $2,
           assigned_at = NOW(),
           dispatch_status = 'ASSIGNED'
       WHERE id = $1`,
      [fixture.order.id, riderId],
    );
  }
}

async function createRider(prefix = 'phase7-test') {
  const fixture = await createRiderFixture(prefix);
  riderIds.add(fixture.rider.id);
  riderIds.add(fixture.otherRider.id);
  return fixture;
}

async function openStream(orderId, actor) {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${tokenFor(actor)}` },
    signal: controller.signal,
  });
  if (!response.ok) {
    return { response, controller, reader: null, pending: '' };
  }
  const client = {
    response,
    controller,
    reader: response.body.getReader(),
    decoder: new TextDecoder(),
    pending: '',
    async nextEvent(timeoutMilliseconds = 1500) {
      const deadline = Date.now() + timeoutMilliseconds;
      while (Date.now() < deadline) {
        const separator = this.pending.indexOf('\n\n');
        if (separator >= 0) {
          const frame = this.pending.slice(0, separator);
          this.pending = this.pending.slice(separator + 2);
          const event = frame.match(/^event: (.+)$/m)?.[1];
          const data = frame.match(/^data: (.+)$/m)?.[1];
          if (event && data) {
            return { event, data: JSON.parse(data) };
          }
          continue;
        }

        const remaining = deadline - Date.now();
        let timeout;
        try {
          const chunk = await Promise.race([
            this.reader.read(),
            new Promise((_, reject) => {
              timeout = setTimeout(() => reject(new Error('Timed out waiting for SSE event')), remaining);
            }),
          ]);
          if (chunk.done) {
            throw new Error('SSE connection ended before the expected event');
          }
          this.pending += this.decoder.decode(chunk.value, { stream: true });
        } finally {
          clearTimeout(timeout);
        }
      }

      this.controller.abort();
      throw new Error('Timed out waiting for SSE event');
    },
    async close() {
      this.controller.abort();
      try {
        await this.reader.cancel();
      } catch {
        // The abort may already have closed the response stream.
      }
    },
  };
  openClients.add(client);
  return client;
}

async function postLocation(rider, latitude, longitude) {
  return fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenFor(rider)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ latitude, longitude }),
  });
}

before(async () => {
  if (!hasTestDatabase || !hasTestRedis) {
    return;
  }

  const client = await pool.connect();
  try {
    await runMigrations(client);
  } finally {
    client.release();
  }
  server = createServer(app);
  server.listen(0);
  await withTimeout(once(server, 'listening'), 2000, 'tracking test server');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  for (const client of openClients) {
    await client.close();
  }
  openClients.clear();
  await new Promise((resolve) => setTimeout(resolve, 25));
});

after(async () => {
  try {
    await trackingHub.close();
    if (server) {
      const closed = new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      server.closeAllConnections();
      await closed;
    }
    if (hasTestDatabase) {
      if (hasTestRedis) {
        await Promise.all([...riderIds].map((riderId) => removeRiderLocation(riderId)));
      }
      await pool.query(
        `DELETE FROM webhook_events
         WHERE event_id LIKE 'phase7-test-%'
            OR order_id IN (
              SELECT id FROM orders
              WHERE customer_id IN (SELECT id FROM users WHERE email LIKE 'phase7-test-%@example.com')
                 OR restaurant_id IN (SELECT id FROM users WHERE email LIKE 'phase7-test-%@example.com')
            )`,
      );
      await pool.query(
        `DELETE FROM orders
         WHERE customer_id IN (SELECT id FROM users WHERE email LIKE 'phase7-test-%@example.com')
            OR restaurant_id IN (SELECT id FROM users WHERE email LIKE 'phase7-test-%@example.com')`,
      );
      await pool.query(
        "DELETE FROM users WHERE email LIKE 'phase7-test-%@example.com'",
      );
    }
    riderIds.clear();
    if (hasTestRedis) {
      await backgroundQueue.obliterate({ force: true });
      await backgroundQueue.close();
      await redisConnection.quit();
    } else {
      redisConnection.disconnect();
    }
  } finally {
    await pool.end();
  }
});

test('an authenticated customer receives an initial snapshot for their own order', trackingTestOptions, async () => {
  const fixture = await createOrder();
  const client = await openStream(fixture.order.id, fixture.customer);

  assert.equal(client.response.status, 200);
  assert.match(client.response.headers.get('content-type'), /text\/event-stream/);
  assert.equal(client.response.headers.get('cache-control'), 'no-cache, no-transform');
  const snapshot = await client.nextEvent();
  assert.equal(snapshot.event, 'order_snapshot');
  assert.equal(snapshot.data.order_id, fixture.order.id);
  assert.equal(snapshot.data.status, 'PLACED');
  assert.equal(snapshot.data.total, fixture.order.total);
});

test('rejects missing authentication and customers who do not own the order', trackingTestOptions, async () => {
  const owner = await createOrder();
  const otherCustomer = await createOrder();

  const unauthenticated = await fetch(`${baseUrl}/api/orders/${owner.order.id}/track`);
  const forbidden = await fetch(`${baseUrl}/api/orders/${owner.order.id}/track`, {
    headers: { Authorization: `Bearer ${tokenFor(otherCustomer.customer)}` },
  });

  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).error.code, 'AUTHENTICATION_REQUIRED');
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, 'FORBIDDEN');
});

test('publishes order status changes to an open tracking stream', trackingTestOptions, async () => {
  const fixture = await createOrder();
  const client = await openStream(fixture.order.id, fixture.customer);
  await client.nextEvent();
  await markPaymentSucceeded(fixture.order, 'phase7-test');

  const accepted = await updateStatus(fixture.order.id, fixture.restaurant, 'ACCEPTED');
  assert.equal(accepted.status, 200);
  const acceptedEvent = await client.nextEvent();
  assert.equal(acceptedEvent.event, 'order_status');
  assert.equal(acceptedEvent.data.order_id, fixture.order.id);
  assert.equal(acceptedEvent.data.status, 'ACCEPTED');
  assert.ok(acceptedEvent.data.updated_at);

  const ready = await updateStatus(fixture.order.id, fixture.restaurant, 'READY');
  assert.equal(ready.status, 200);
  assert.equal((await client.nextEvent()).data.status, 'READY');

  const pickedUp = await updateStatus(fixture.order.id, fixture.admin, 'PICKED_UP');
  assert.equal(pickedUp.status, 200);
  assert.equal((await client.nextEvent()).data.status, 'PICKED_UP');

  const delivered = await updateStatus(fixture.order.id, fixture.admin, 'DELIVERED');
  assert.equal(delivered.status, 200);
  assert.equal((await client.nextEvent()).data.status, 'DELIVERED');
});

test('publishes assigned rider locations and recalculated estimated ETAs for every active order', trackingTestOptions, async () => {
  const riderFixture = await createRider();
  const firstOrder = await createOrder();
  const secondOrder = await createOrder();
  await prepareReadyOrder(firstOrder, riderFixture.rider.id);
  await prepareReadyOrder(secondOrder, riderFixture.rider.id);
  const initialLocation = await postLocation(riderFixture.rider, 37.7749, -122.4194);
  assert.equal(initialLocation.status, 200);

  const firstStream = await openStream(firstOrder.order.id, firstOrder.customer);
  const secondStream = await openStream(secondOrder.order.id, secondOrder.customer);
  const firstSnapshot = await firstStream.nextEvent();
  const initialEta = await firstStream.nextEvent();
  await secondStream.nextEvent();
  await secondStream.nextEvent();
  assert.equal(firstSnapshot.data.assigned_rider_id, riderFixture.rider.id);
  assert.equal(initialEta.event, 'eta_update');
  assert.equal(initialEta.data.is_estimate, true);

  const locationResponse = await postLocation(riderFixture.rider, 37.775, -122.4194);
  assert.equal(locationResponse.status, 200);
  const firstLocation = await firstStream.nextEvent();
  const firstEta = await firstStream.nextEvent();
  const secondLocation = await secondStream.nextEvent();
  const secondEta = await secondStream.nextEvent();

  assert.equal(firstLocation.event, 'rider_location');
  assert.equal(firstLocation.data.order_id, firstOrder.order.id);
  assert.equal(firstLocation.data.latitude, 37.775);
  assert.equal(firstEta.event, 'eta_update');
  assert.equal(firstEta.data.is_estimate, true);
  assert.equal(secondLocation.data.order_id, secondOrder.order.id);
  assert.equal(secondEta.event, 'eta_update');
});

test('does not publish another rider location to unrelated order subscribers', trackingTestOptions, async () => {
  const assignedRider = await createRider();
  const unrelatedRider = await createRider();
  const fixture = await createOrder();
  await prepareReadyOrder(fixture, assignedRider.rider.id);
  const client = await openStream(fixture.order.id, fixture.customer);
  await client.nextEvent();

  const unrelatedPing = await postLocation(unrelatedRider.rider, 37.775, -122.4194);
  assert.equal(unrelatedPing.status, 200);
  await assert.rejects(client.nextEvent(200), /Timed out waiting for SSE event/);
});

test('ETA is a straight-line estimate and is unavailable without coordinates', () => {
  const estimate = calculateEta(
    'order-1',
    { latitude: 37.7749, longitude: -122.4194 },
    { latitude: 37.7759, longitude: -122.4194 },
  );
  assert.equal(estimate.order_id, 'order-1');
  assert.equal(estimate.method, 'straight_line_distance');
  assert.equal(estimate.destination, 'restaurant');
  assert.equal(estimate.is_estimate, true);
  assert.ok(estimate.distance_meters > 100);
  assert.equal(
    calculateEta('order-1', null, { latitude: 37.7759, longitude: -122.4194 }),
    null,
  );
  assert.equal(
    calculateEta('order-1', { latitude: 91, longitude: 0 }, { latitude: 0, longitude: 0 }),
    null,
  );
});

test('closing an SSE client removes its order listener', trackingTestOptions, async () => {
  const fixture = await createOrder();
  const client = await openStream(fixture.order.id, fixture.customer);
  await client.nextEvent();
  assert.equal(trackingHub.listenerCount(fixture.order.id), 1);

  await client.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(trackingHub.listenerCount(fixture.order.id), 0);
});

test('Redis subscriber recovers after reconnecting and continues delivering events', trackingTestOptions, async () => {
  const subscriber = redisConnection.duplicate();
  const hub = createTrackingHub(() => subscriber);
  const orderId = 'phase7-reconnect-test';
  const received = [];
  const unsubscribe = await hub.subscribe(orderId, (event, payload) => {
    received.push({ event, payload });
  });
  try {
    subscriber.emit('error', new Error('simulated subscriber error'));
    assert.equal(received[0].event, 'tracking_error');
    const ended = new Promise((resolve) => subscriber.once('end', resolve));
    subscriber.disconnect();
    await withTimeout(ended, 2000, 'Redis subscriber disconnect');
    await withTimeout(subscriber.connect(), 2000, 'Redis subscriber reconnect');

    await redisConnection.publish(
      orderTrackingChannel(orderId),
      JSON.stringify({ event: 'order_status', payload: { order_id: orderId, status: 'READY' } }),
    );
    await withTimeout(
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 2000;
        const poll = () => {
          if (received.some(({ event }) => event === 'order_status')) {
            resolve();
          } else if (Date.now() >= deadline) {
            reject(new Error('Timed out waiting for the recovered tracking event'));
          } else {
            setTimeout(poll, 10);
          }
        };
        poll();
      }),
      2200,
      'tracking event after subscriber recovery',
    );

    const delivered = received.find(({ event }) => event === 'order_status');
    assert.ok(delivered);
    assert.equal(delivered.payload.status, 'READY');
    assert.ok(received.some(({ event }) => event === 'tracking_reconnected'));
  } finally {
    unsubscribe();
    await hub.close();
  }
});
