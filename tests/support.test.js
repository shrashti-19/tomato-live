import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { createQuestionClassifier } from '../src/modules/support/provider.js';
import {
  createOrderFixture,
  placeOrder,
  tokenFor,
} from './helpers/order-api.js';
import { createRiderFixture } from './helpers/rider-api.js';
import { removeRiderLocation, storeRiderLocation } from '../src/modules/riders/location-store.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const hasTestRedis = Boolean(process.env.TEST_REDIS_URL);
const databaseTestOptions = {
  skip: hasTestDatabase ? false : 'Set TEST_DATABASE_URL to run support integration tests',
};
const trackingTestOptions = {
  skip: !hasTestDatabase
    ? 'Set TEST_DATABASE_URL to run support integration tests'
    : !hasTestRedis
      ? 'Set TEST_REDIS_URL to run tracking fact integration tests'
      : false,
};
const riderIds = new Set();

async function ask(orderId, actor, question = 'Where is my order?') {
  return request(app)
    .post('/api/support/ask')
    .set('Authorization', `Bearer ${tokenFor(actor)}`)
    .send({ order_id: orderId, question });
}

async function createPlacedOrder() {
  const fixture = await createOrderFixture('phase8-test');
  const order = await placeOrder(fixture);
  assert.equal(order.status, 201);
  return { ...fixture, order: order.body };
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
});

after(async () => {
  try {
    if (hasTestDatabase) {
      await pool.query(
        `DELETE FROM webhook_events
         WHERE order_id IN (
           SELECT id FROM orders
           WHERE customer_id IN (SELECT id FROM users WHERE email LIKE 'phase8-test-%@example.com')
              OR restaurant_id IN (SELECT id FROM users WHERE email LIKE 'phase8-test-%@example.com')
         )`,
      );
      await pool.query(
        `DELETE FROM orders
         WHERE customer_id IN (SELECT id FROM users WHERE email LIKE 'phase8-test-%@example.com')
            OR restaurant_id IN (SELECT id FROM users WHERE email LIKE 'phase8-test-%@example.com')`,
      );
      await pool.query(
        "DELETE FROM users WHERE email LIKE 'phase8-test-%@example.com' OR email LIKE 'phase8-rider-%@example.com'",
      );
    }
    if (hasTestRedis) {
      await Promise.all([...riderIds].map((riderId) => removeRiderLocation(riderId)));
    }
    riderIds.clear();
  } finally {
    if (process.env.TEST_REDIS_URL) {
      const [{ backgroundQueue }, { redisConnection }] = await Promise.all([
        import('../src/infrastructure/queue.js'),
        import('../src/infrastructure/redis.js'),
      ]);
      await backgroundQueue.close();
      await redisConnection.quit();
    } else {
      const { redisConnection } = await import('../src/infrastructure/redis.js');
      redisConnection.disconnect();
    }
    await pool.end();
  }
});

test('answers with verified status and explicitly unavailable tracking data', databaseTestOptions, async () => {
  const fixture = await createPlacedOrder();
  const response = await ask(fixture.order.id, fixture.customer);

  assert.equal(response.status, 200);
  assert.equal(response.body.intent, 'WHERE');
  assert.equal(response.body.facts.status, 'PLACED');
  assert.equal(response.body.facts.rider_assigned, false);
  assert.equal(response.body.facts.rider_location, null);
  assert.equal(response.body.facts.eta, null);
  assert.equal(response.body.facts.recent_events[0].to_status, 'PLACED');
  assert.match(response.body.answer, /currently PLACED/);
  assert.match(response.body.answer, /ETA is currently unavailable/);
  assert.equal(Object.hasOwn(response.body, 'customer_id'), false);
  assert.equal(JSON.stringify(response.body).includes(fixture.customer.id), false);
});

test('requires authentication, valid input, and an order the customer owns', databaseTestOptions, async () => {
  const fixture = await createPlacedOrder();
  const unauthenticated = await request(app)
    .post('/api/support/ask')
    .send({ order_id: fixture.order.id, question: 'Where is my order?' });
  const invalidBody = await request(app)
    .post('/api/support/ask')
    .set('Authorization', `Bearer ${tokenFor(fixture.customer)}`)
    .send({ order_id: fixture.order.id, question: '   ' });
  const otherCustomer = await createPlacedOrder();
  const forbidden = await ask(fixture.order.id, otherCustomer.customer);
  const missing = await ask(randomUUID(), fixture.customer);

  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.error.code, 'AUTHENTICATION_REQUIRED');
  assert.equal(invalidBody.status, 400);
  assert.equal(invalidBody.body.error.code, 'VALIDATION_ERROR');
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'ORDER_NOT_FOUND');
});

test('allows admins to access an order using existing authorization rules', databaseTestOptions, async () => {
  const fixture = await createPlacedOrder();
  const response = await ask(fixture.order.id, fixture.admin, 'Where is my order?');

  assert.equal(response.status, 200);
  assert.equal(response.body.facts.status, 'PLACED');
});

test('uses live rider location and a verified straight-line ETA when available', trackingTestOptions, async () => {
  const fixture = await createPlacedOrder();
  const riderFixture = await createRiderFixture('phase8-rider');
  riderIds.add(riderFixture.rider.id);
  riderIds.add(riderFixture.otherRider.id);
  await pool.query(
    'UPDATE restaurants SET latitude = 37.7749, longitude = -122.4194 WHERE id = $1',
    [fixture.restaurant.id],
  );
  await pool.query(
    `UPDATE orders
     SET status = 'READY',
         assigned_rider_id = $2,
         assigned_at = NOW(),
         dispatch_status = 'ASSIGNED'
     WHERE id = $1`,
    [fixture.order.id, riderFixture.rider.id],
  );
  await storeRiderLocation(riderFixture.rider.id, -122.4194, 37.7759);

  const response = await ask(fixture.order.id, fixture.customer, 'Where is my order?');

  assert.equal(response.status, 200);
  assert.equal(response.body.facts.rider_assigned, true);
  assert.ok(Math.abs(response.body.facts.rider_location.latitude - 37.7759) < 0.00002);
  assert.ok(Math.abs(response.body.facts.rider_location.longitude + 122.4194) < 0.00002);
  assert.equal(response.body.facts.eta.method, 'straight_line_distance');
  assert.equal(response.body.facts.eta.is_estimate, true);
  assert.match(response.body.answer, /straight-line estimate/);
});

test('classifies only recorded dispatch conditions and does not invent a delay cause', databaseTestOptions, async () => {
  const fixture = await createPlacedOrder();
  await pool.query(
    `UPDATE orders
     SET status = 'READY', dispatch_status = 'NO_RIDERS', updated_at = NOW()
     WHERE id = $1`,
    [fixture.order.id],
  );

  const response = await ask(fixture.order.id, fixture.customer, 'Why is my order late?');

  assert.equal(response.status, 200);
  assert.equal(response.body.intent, 'WHY');
  assert.equal(response.body.delay_classification.certainty, 'confirmed_condition');
  assert.equal(
    response.body.delay_classification.reasons[0].code,
    'NO_ELIGIBLE_RIDER',
  );
  assert.match(response.body.answer, /may contribute to a delay/);

  const unknownFixture = await createPlacedOrder();
  const unknown = await ask(
    unknownFixture.order.id,
    unknownFixture.customer,
    'Why is my order late?',
  );
  assert.equal(unknown.body.delay_classification.certainty, 'unknown');
  assert.deepEqual(unknown.body.delay_classification.reasons, []);
  assert.match(unknown.body.answer, /No confirmed delay reason is available/);
});

test('falls back safely when the AI provider is unavailable', async () => {
  const classify = createQuestionClassifier({
    providerUrl: 'https://provider.invalid/v1/chat/completions',
    model: 'test-model',
    timeoutMs: 1000,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await classify('Why is my order late?'), 'WHY');
  } finally {
    console.error = originalError;
  }
});

test('accepts only provider intent and never provider-generated order facts or prose', async () => {
  let providerRequest;
  const classify = createQuestionClassifier({
    providerUrl: 'https://provider.invalid/v1/chat/completions',
    model: 'test-model',
    timeoutMs: 1000,
    fetchImpl: async (_url, options) => {
      providerRequest = options;
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                intent: 'WHERE',
                answer: 'Your order is DELIVERED and the rider is 2 minutes away.',
                status: 'DELIVERED',
              }),
            },
          }],
        }),
      };
    },
  });

  assert.equal(await classify('Where is my order?'), 'WHERE');
  const body = JSON.parse(providerRequest.body);
  assert.equal(body.messages[1].content, 'Where is my order?');
  assert.equal(JSON.stringify(body).includes('order_id'), false);
  assert.equal(JSON.stringify(body).includes('status'), false);
});
