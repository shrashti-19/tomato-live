import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { pool } from '../src/db/pool.js';
import { redisConnection } from '../src/infrastructure/redis.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { env } from '../src/config/env.js';
import {
  createOrderFixture,
  placeOrder,
  postWebhook,
  updateStatus,
} from './helpers/order-api.js';
import { signRawWebhookBody } from '../src/modules/payments/mock-provider.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const hasTestRedis = Boolean(process.env.TEST_REDIS_URL);
const databaseTestOptions = {
  skip: hasTestDatabase ? false : 'Set TEST_DATABASE_URL to run payment integration tests',
};

function paymentEvent(order, options = {}) {
  return {
    id: options.id ?? `phase4-test-${randomUUID()}`,
    type: options.type ?? 'payment.succeeded',
    data: {
      order_id: order.id,
      amount: options.amount ?? order.total,
    },
  };
}

function signedBody(event, timestamp) {
  const rawBody = Buffer.from(JSON.stringify(event));
  return {
    rawBody,
    signature: signRawWebhookBody(rawBody, timestamp),
  };
}

function submit(event, timestamp) {
  const { rawBody, signature } = signedBody(event, timestamp);
  return postWebhook(rawBody, signature);
}

async function createPendingOrder() {
  const fixture = await createOrderFixture('phase4-test');
  const orderResponse = await placeOrder(fixture, randomUUID());
  assert.equal(orderResponse.status, 201);

  return { fixture, order: orderResponse.body };
}

async function readPaymentAndOrder(orderId) {
  const result = await pool.query(
    `SELECT p.status AS payment_status, p.amount,
            o.status AS order_status, o.total
     FROM payments p
     JOIN orders o ON o.id = p.order_id
     WHERE o.id = $1`,
    [orderId],
  );
  return result.rows[0];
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
         WHERE event_id LIKE 'phase4-test-%'
            OR order_id IN (
              SELECT id FROM orders
              WHERE customer_id IN (SELECT id FROM users WHERE email LIKE $1)
                 OR restaurant_id IN (SELECT id FROM users WHERE email LIKE $1)
            )`,
        ['phase4-test-%@example.com'],
      );
      await pool.query(
        `DELETE FROM orders
         WHERE customer_id IN (SELECT id FROM users WHERE email LIKE $1)
            OR restaurant_id IN (SELECT id FROM users WHERE email LIKE $1)`,
        ['phase4-test-%@example.com'],
      );
      await pool.query(
        'DELETE FROM users WHERE email LIKE $1',
        ['phase4-test-%@example.com'],
      );
    }
  } finally {
    if (hasTestRedis) {
      await redisConnection.quit();
    } else {
      redisConnection.disconnect();
    }
    await pool.end();
  }
});

test('valid signed webhook succeeds and restaurant can then accept the order', databaseTestOptions, async () => {
  const { fixture, order } = await createPendingOrder();
  const response = await submit(paymentEvent(order));

  assert.equal(response.status, 200);
  assert.equal(response.body.payment_status, 'SUCCEEDED');

  const paid = await readPaymentAndOrder(order.id);
  assert.equal(paid.payment_status, 'SUCCEEDED');
  assert.equal(paid.order_status, 'PLACED');

  const accepted = await updateStatus(order.id, fixture.restaurant, 'ACCEPTED');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'ACCEPTED');
});

test('rejects invalid signatures without changing payment or order state', databaseTestOptions, async () => {
  const { order } = await createPendingOrder();
  const event = paymentEvent(order);
  const rawBody = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const response = await postWebhook(rawBody, `t=${timestamp},v1=${'0'.repeat(64)}`);

  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, 'INVALID_SIGNATURE');
  const state = await readPaymentAndOrder(order.id);
  assert.equal(state.payment_status, 'PENDING');
  assert.equal(state.order_status, 'PLACED');
});

test('rejects a request body modified after signing', databaseTestOptions, async () => {
  const { order } = await createPendingOrder();
  const event = paymentEvent(order);
  const original = signedBody(event);
  const modifiedBody = Buffer.from(JSON.stringify({
    ...event,
    data: { ...event.data, amount: order.total + 1 },
  }));
  const response = await postWebhook(modifiedBody, original.signature);

  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, 'INVALID_SIGNATURE');
  assert.equal((await readPaymentAndOrder(order.id)).payment_status, 'PENDING');
});

test('rejects timestamps outside the configured replay window', databaseTestOptions, async () => {
  const { order } = await createPendingOrder();
  const timestamp = Math.floor(Date.now() / 1000) - env.webhookReplayWindowSeconds - 1;
  const response = await submit(paymentEvent(order), timestamp);

  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, 'WEBHOOK_TIMESTAMP_EXPIRED');
  assert.equal((await readPaymentAndOrder(order.id)).payment_status, 'PENDING');
});

test('rejects a duplicate webhook event ID', databaseTestOptions, async () => {
  const { order } = await createPendingOrder();
  const event = paymentEvent(order);
  const first = await submit(event);
  const duplicate = await submit(event);

  assert.equal(first.status, 200);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, 'DUPLICATE_WEBHOOK_EVENT');

  const events = await pool.query(
    'SELECT COUNT(*)::int AS count FROM webhook_events WHERE event_id = $1',
    [event.id],
  );
  assert.equal(events.rows[0].count, 1);
});

test('handles concurrent duplicate webhook deliveries exactly once', databaseTestOptions, async () => {
  const { order } = await createPendingOrder();
  const event = paymentEvent(order);
  const signed = signedBody(event);
  const [first, second] = await Promise.all([
    postWebhook(signed.rawBody, signed.signature),
    postWebhook(signed.rawBody, signed.signature),
  ]);
  const responses = [first, second];

  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  assert.equal(
    responses.find((response) => response.status === 409).body.error.code,
    'DUPLICATE_WEBHOOK_EVENT',
  );
  const state = await readPaymentAndOrder(order.id);
  assert.equal(state.payment_status, 'SUCCEEDED');
  assert.equal(state.order_status, 'PLACED');
});

test('rejects payment amounts that differ from both payment and order totals', databaseTestOptions, async () => {
  const { order } = await createPendingOrder();
  const event = paymentEvent(order, { amount: order.total + 1 });
  const response = await submit(event);

  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'PAYMENT_AMOUNT_MISMATCH');
  const state = await readPaymentAndOrder(order.id);
  assert.equal(state.payment_status, 'PENDING');
  assert.equal(state.order_status, 'PLACED');
});

test('blocks restaurant acceptance before payment succeeds', databaseTestOptions, async () => {
  const { fixture, order } = await createPendingOrder();
  const response = await updateStatus(order.id, fixture.restaurant, 'ACCEPTED');

  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await readPaymentAndOrder(order.id)).order_status, 'PLACED');
});

test('a failed signed payment never permits order acceptance', databaseTestOptions, async () => {
  const { fixture, order } = await createPendingOrder();
  const response = await submit(paymentEvent(order, { type: 'payment.failed' }));
  const accepted = await updateStatus(order.id, fixture.restaurant, 'ACCEPTED');

  assert.equal(response.status, 200);
  assert.equal(response.body.payment_status, 'FAILED');
  assert.equal(accepted.status, 409);
  assert.equal(accepted.body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await readPaymentAndOrder(order.id)).order_status, 'PLACED');
});
