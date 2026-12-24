import { randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { pool } from '../../src/db/pool.js';
import { env } from '../../src/config/env.js';
import { authenticate } from '../../src/middleware/authenticate.js';
import { authorizeRoles } from '../../src/middleware/authorize-roles.js';
import orderRouter from '../../src/modules/orders/routes.js';
import {
  createSuccessEvent,
  signRawWebhookBody,
} from '../../src/modules/payments/mock-provider.js';
import paymentWebhookRouter from '../../src/modules/payments/routes.js';
import { errorHandler } from '../../src/shared/error-handler.js';

export const testApp = express();
testApp.use(
  '/api/payments/webhook',
  express.raw({ type: 'application/json' }),
  paymentWebhookRouter,
);
testApp.use(express.json());
testApp.use('/api/orders', orderRouter);
testApp.get(
  '/admin-check',
  authenticate,
  authorizeRoles('admin'),
  (_request, response) => response.json({ access: 'admin' }),
);
testApp.use(errorHandler);

export function tokenFor(user) {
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

export async function createOrderFixture(prefix = 'phase3-test') {
  const testEmail = () => `${prefix}-${randomUUID()}@example.com`;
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

  await pool.query('INSERT INTO restaurants (id) VALUES ($1)', [restaurant.id]);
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

export function orderBody(fixture, quantity = 2) {
  return {
    restaurant_id: fixture.restaurant.id,
    items: [
      { menu_item_id: fixture.menuItems[0].id, quantity },
      { menu_item_id: fixture.menuItems[1].id, quantity: 1 },
    ],
    total: quantity * 10.25 + 2,
  };
}

export async function placeOrder(fixture, key = randomUUID(), body = orderBody(fixture)) {
  return request(testApp)
    .post('/api/orders')
    .set('Authorization', `Bearer ${tokenFor(fixture.customer)}`)
    .set('Idempotency-Key', key)
    .send(body);
}

export async function updateStatus(orderId, user, status, reason) {
  return request(testApp)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${tokenFor(user)}`)
    .send({ status, reason });
}

export function postWebhook(rawBody, signatureHeader) {
  return request(testApp)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signatureHeader)
    .send(rawBody.toString('utf8'));
}

export async function markPaymentSucceeded(order, eventPrefix = 'phase3-test') {
  const event = createSuccessEvent(
    order.id,
    order.total,
    `${eventPrefix}-${randomUUID()}`,
  );
  const rawBody = Buffer.from(JSON.stringify(event));

  return postWebhook(rawBody, signRawWebhookBody(rawBody));
}
