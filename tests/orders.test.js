import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { env } from '../src/config/env.js';
import orderRouter from '../src/modules/orders/routes.js';
import { errorHandler } from '../src/shared/error-handler.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const databaseTestOptions = {
  skip: hasTestDatabase ? false : 'Set TEST_DATABASE_URL to run order integration tests',
};
const testApp = express();
testApp.use(express.json());
testApp.use('/api/orders', orderRouter);
testApp.use(errorHandler);

function testEmail() {
  return `phase3-test-${randomUUID()}@example.com`;
}

function tokenFor(user) {
  return jwt.sign(
    { role: user.role },
    env.jwtSecret,
    {
      algorithm: 'HS256',
      subject: user.id,
      expiresIn: '1h',
    },
  );
}

async function createFixture() {
  const customerResult = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Order Test Customer', $1, 'test-only-hash', 'customer')
     RETURNING id`,
    [testEmail()],
  );
  const restaurantUserResult = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Order Test Restaurant', $1, 'test-only-hash', 'restaurant')
     RETURNING id`,
    [testEmail()],
  );
  const adminUserResult = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Order Test Admin', $1, 'test-only-hash', 'admin')
     RETURNING id`,
    [testEmail()],
  );
  const customer = { id: customerResult.rows[0].id, role: 'customer' };
  const restaurant = { id: restaurantUserResult.rows[0].id, role: 'restaurant' };
  const admin = { id: adminUserResult.rows[0].id, role: 'admin' };

  await pool.query(
    'INSERT INTO restaurants (id) VALUES ($1)',
    [restaurant.id],
  );
  const menuResult = await pool.query(
    `INSERT INTO menu_items (restaurant_id, name, price)
     VALUES ($1, 'Test Fixture Bowl', 10.25), ($1, 'Test Fixture Drink', 2.00)
     RETURNING id, name, price`,
    [restaurant.id],
  );

  return {
    customer,
    restaurant,
    admin,
    menuItems: menuResult.rows.sort((left, right) => left.name.localeCompare(right.name)),
  };
}

function orderBody(fixture, quantity = 2) {
  return {
    restaurant_id: fixture.restaurant.id,
    items: [
      { menu_item_id: fixture.menuItems[0].id, quantity },
      { menu_item_id: fixture.menuItems[1].id, quantity: 1 },
    ],
    total: quantity * 10.25 + 2,
  };
}

async function placeOrder(fixture, key = randomUUID(), body = orderBody(fixture)) {
  return request(testApp)
    .post('/api/orders')
    .set('Authorization', `Bearer ${tokenFor(fixture.customer)}`)
    .set('Idempotency-Key', key)
    .send(body);
}

async function updateStatus(orderId, user, status, reason) {
  return request(testApp)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${tokenFor(user)}`)
    .send({ status, reason });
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
        `DELETE FROM orders
         WHERE customer_id IN (SELECT id FROM users WHERE email LIKE $1)
            OR restaurant_id IN (SELECT id FROM users WHERE email LIKE $1)`,
        ['phase3-test-%@example.com'],
      );
      await pool.query(
        'DELETE FROM users WHERE email LIKE $1',
        ['phase3-test-%@example.com'],
      );
    }
  } finally {
    await pool.end();
  }
});

test('creates an order with database-priced item snapshots', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const response = await placeOrder(fixture);

  assert.equal(response.status, 201);
  assert.match(response.body.id, /^[0-9a-f-]{36}$/i);
  assert.equal(response.body.status, 'PLACED');
  assert.equal(response.body.total, 22.5);

  const stored = await pool.query(
    `SELECT COUNT(*)::int AS item_count, SUM(line_total)::text AS total
     FROM order_items
     WHERE order_id = $1`,
    [response.body.id],
  );
  assert.equal(stored.rows[0].item_count, 2);
  assert.equal(Number(stored.rows[0].total), response.body.total);
});

test('returns the original order for duplicate idempotency keys', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const key = randomUUID();
  const [first, replay] = await Promise.all([
    placeOrder(fixture, key),
    placeOrder(fixture, key),
  ]);
  const changedRequest = await placeOrder(fixture, key, orderBody(fixture, 3));
  const mismatchedReplayTotal = await placeOrder(fixture, key, {
    ...orderBody(fixture),
    total: 1,
  });

  assert.equal(first.status, 201);
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, first.body.id);
  assert.equal(changedRequest.status, 409);
  assert.equal(changedRequest.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(mismatchedReplayTotal.status, 400);
  assert.equal(mismatchedReplayTotal.body.error.code, 'TOTAL_MISMATCH');

  const count = await pool.query(
    'SELECT COUNT(*)::int AS count FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [fixture.customer.id, key],
  );
  const eventCount = await pool.query(
    'SELECT COUNT(*)::int AS count FROM order_events WHERE order_id = $1',
    [first.body.id],
  );
  assert.equal(count.rows[0].count, 1);
  assert.equal(eventCount.rows[0].count, 1);
});

test('retrieves order items only for an authorized customer or restaurant', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const order = await placeOrder(fixture);
  const customerRead = await request(testApp)
    .get(`/api/orders/${order.body.id}`)
    .set('Authorization', `Bearer ${tokenFor(fixture.customer)}`);
  const restaurantRead = await request(testApp)
    .get(`/api/orders/${order.body.id}`)
    .set('Authorization', `Bearer ${tokenFor(fixture.restaurant)}`);
  const otherCustomer = { id: randomUUID(), role: 'customer' };
  const forbiddenRead = await request(testApp)
    .get(`/api/orders/${order.body.id}`)
    .set('Authorization', `Bearer ${tokenFor(otherCustomer)}`);
  const unauthenticatedRead = await request(testApp).get(`/api/orders/${order.body.id}`);

  assert.equal(customerRead.status, 200);
  assert.equal(customerRead.body.status, 'PLACED');
  assert.equal(customerRead.body.total, 22.5);
  assert.deepEqual(
    customerRead.body.items.map((item) => item.name),
    ['Test Fixture Bowl', 'Test Fixture Drink'],
  );
  assert.equal(restaurantRead.status, 200);
  assert.equal(forbiddenRead.status, 403);
  assert.equal(forbiddenRead.body.error.code, 'FORBIDDEN');
  assert.equal(unauthenticatedRead.status, 401);
});

test('allows only the legal status sequence and records every change', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const order = await placeOrder(fixture);

  const accepted = await updateStatus(order.body.id, fixture.restaurant, 'ACCEPTED');
  const ready = await updateStatus(order.body.id, fixture.restaurant, 'READY');
  const pickedUp = await updateStatus(order.body.id, fixture.admin, 'PICKED_UP');
  const delivered = await updateStatus(order.body.id, fixture.admin, 'DELIVERED');

  assert.deepEqual(
    [accepted.status, ready.status, pickedUp.status, delivered.status],
    [200, 200, 200, 200],
  );
  assert.equal(delivered.body.status, 'DELIVERED');

  const events = await pool.query(
    `SELECT from_status, to_status
     FROM order_events
     WHERE order_id = $1
     ORDER BY id`,
    [order.body.id],
  );
  assert.deepEqual(
    events.rows.map(({ from_status, to_status }) => [from_status, to_status]),
    [
      [null, 'PLACED'],
      ['PLACED', 'ACCEPTED'],
      ['ACCEPTED', 'READY'],
      ['READY', 'PICKED_UP'],
      ['PICKED_UP', 'DELIVERED'],
    ],
  );
});

test('rejects illegal transitions without changing order or event history', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const order = await placeOrder(fixture);
  const response = await updateStatus(order.body.id, fixture.restaurant, 'READY');

  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'INVALID_STATUS_TRANSITION');

  const stored = await pool.query(
    `SELECT o.status, COUNT(e.id)::int AS event_count
     FROM orders o
     JOIN order_events e ON e.order_id = o.id
     WHERE o.id = $1
     GROUP BY o.id`,
    [order.body.id],
  );
  assert.equal(stored.rows[0].status, 'PLACED');
  assert.equal(stored.rows[0].event_count, 1);
});

test('applies cancellation rules for customers, restaurants, and admins', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const customerCancellable = await placeOrder(fixture);
  const customerCancelled = await updateStatus(
    customerCancellable.body.id,
    fixture.customer,
    'CANCELLED',
    'Changed my mind',
  );
  assert.equal(customerCancelled.status, 200);
  assert.equal(customerCancelled.body.status, 'CANCELLED');

  const restaurantCancellable = await placeOrder(fixture);
  await updateStatus(restaurantCancellable.body.id, fixture.restaurant, 'ACCEPTED');
  const customerTooLate = await updateStatus(
    restaurantCancellable.body.id,
    fixture.customer,
    'CANCELLED',
    'Changed my mind',
  );
  const restaurantCancelled = await updateStatus(
    restaurantCancellable.body.id,
    fixture.restaurant,
    'CANCELLED',
    'Kitchen unavailable',
  );
  assert.equal(customerTooLate.status, 409);
  assert.equal(customerTooLate.body.error.code, 'CANCELLATION_NOT_ALLOWED');
  assert.equal(restaurantCancelled.status, 200);

  const pickedUp = await placeOrder(fixture);
  await updateStatus(pickedUp.body.id, fixture.admin, 'ACCEPTED');
  await updateStatus(pickedUp.body.id, fixture.admin, 'READY');
  await updateStatus(pickedUp.body.id, fixture.admin, 'PICKED_UP');
  const adminTooLate = await updateStatus(
    pickedUp.body.id,
    fixture.admin,
    'CANCELLED',
    'Operational cancellation',
  );
  assert.equal(adminTooLate.status, 409);
  assert.equal(adminTooLate.body.error.code, 'CANCELLATION_NOT_ALLOWED');
});

test('requires a customer token and idempotency key to create an order', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const missingKey = await request(testApp)
    .post('/api/orders')
    .set('Authorization', `Bearer ${tokenFor(fixture.customer)}`)
    .send(orderBody(fixture));
  const wrongRole = await request(testApp)
    .post('/api/orders')
    .set('Authorization', `Bearer ${tokenFor(fixture.restaurant)}`)
    .set('Idempotency-Key', randomUUID())
    .send(orderBody(fixture));
  const noToken = await request(testApp)
    .post('/api/orders')
    .set('Idempotency-Key', randomUUID())
    .send(orderBody(fixture));

  assert.equal(missingKey.status, 400);
  assert.equal(missingKey.body.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal(wrongRole.status, 403);
  assert.equal(noToken.status, 401);
});

test('rejects client totals that disagree with menu prices', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const key = randomUUID();
  const response = await placeOrder(fixture, key, {
    ...orderBody(fixture),
    total: 1,
  });

  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'TOTAL_MISMATCH');
  const count = await pool.query(
    'SELECT COUNT(*)::int AS count FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [fixture.customer.id, key],
  );
  assert.equal(count.rows[0].count, 0);
});

test('rejects unknown restaurants, unavailable menu items, and invalid quantities', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const wrongRestaurant = await placeOrder(fixture, randomUUID(), {
    ...orderBody(fixture),
    restaurant_id: randomUUID(),
  });
  const invalidQuantity = await placeOrder(fixture, randomUUID(), {
    ...orderBody(fixture),
    items: [{ menu_item_id: fixture.menuItems[0].id, quantity: 0 }],
  });
  const unavailableMenuItem = await placeOrder(fixture, randomUUID(), {
    ...orderBody(fixture),
    items: [{ menu_item_id: randomUUID(), quantity: 1 }],
  });

  assert.equal(wrongRestaurant.status, 404);
  assert.equal(wrongRestaurant.body.error.code, 'RESTAURANT_NOT_FOUND');
  assert.equal(invalidQuantity.status, 400);
  assert.equal(invalidQuantity.body.error.code, 'VALIDATION_ERROR');
  assert.equal(unavailableMenuItem.status, 400);
  assert.equal(unavailableMenuItem.body.error.code, 'INVALID_MENU_ITEMS');
});
