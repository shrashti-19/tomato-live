import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { createDispatchWorker } from '../src/modules/dispatch/worker.js';
import { createEvalActorsRouter } from '../src/modules/eval/routes.js';
import { RIDER_GEO_KEY, removeRiderLocation, riderOnlineKey } from '../src/modules/riders/location-store.js';
import { redisConnection } from '../src/infrastructure/redis.js';
import { signRawWebhookBody } from '../src/modules/payments/mock-provider.js';
import { errorHandler } from '../src/shared/error-handler.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const hasTestRedis = Boolean(process.env.TEST_REDIS_URL);
const integrationTestOptions = {
  skip: !hasTestDatabase
    ? 'Set TEST_DATABASE_URL to run evaluation actor integration tests'
    : !hasTestRedis
      ? 'Set TEST_REDIS_URL to run evaluation actor location and dispatch tests'
      : false,
};
const enabledEvalApp = express();
enabledEvalApp.use(express.json());
enabledEvalApp.use('/api/eval', createEvalActorsRouter({ enabled: true }));
enabledEvalApp.use(errorHandler);

const actorIds = new Set();
const riderIds = new Set();
let orderId;
let webhookEventId;
let dispatchWorker;

const near = { lat: 37.7749, lng: -122.4194 };

function actorToken(actor, role) {
  const claims = jwt.verify(actor.token, env.jwtSecret, { algorithms: ['HS256'] });
  assert.equal(claims.sub, actor.id);
  assert.equal(claims.role, role);
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));
}

async function waitForOffer(rider, expectedOrderId) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const response = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    assert.equal(response.status, 200);
    const offer = response.body.offers.find(({ order_id }) => order_id === expectedOrderId);
    if (offer) {
      return offer;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error('Timed out waiting for the generated rider to receive an offer');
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
    if (dispatchWorker) {
      await dispatchWorker.close();
    }
    if (hasTestDatabase) {
      if (hasTestRedis) {
        await Promise.all([...riderIds].map((riderId) => removeRiderLocation(riderId)));
      }
      if (webhookEventId) {
        await pool.query('DELETE FROM webhook_events WHERE event_id = $1', [webhookEventId]);
      }
      if (orderId) {
        await pool.query('DELETE FROM orders WHERE id = $1', [orderId]);
      }
      if (actorIds.size > 0) {
        await pool.query(
          'DELETE FROM users WHERE id = ANY($1::uuid[])',
          [[...actorIds]],
        );
      }
    }
  } finally {
    if (hasTestRedis) {
      const { backgroundQueue } = await import('../src/infrastructure/queue.js');
      await backgroundQueue.obliterate({ force: true });
      await backgroundQueue.close();
      await redisConnection.quit();
    } else {
      redisConnection.disconnect();
    }
    await pool.end();
  }
});

test('evaluation actor endpoint is disabled by default', async () => {
  assert.equal(env.evalActorsEnabled, false);
  const response = await request(app)
    .post('/api/eval/actors')
    .send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near,
      rider_capacity: 2,
    });

  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, 'NOT_FOUND');
});

test('rejects invalid actor counts, capacity, and coordinates', async () => {
  const validRequest = {
    riders: 1,
    restaurants: 1,
    customers: 1,
    near,
    rider_capacity: 2,
  };
  const invalidRequests = [
    { ...validRequest, riders: 101 },
    { ...validRequest, restaurants: -1 },
    { ...validRequest, customers: 1.5 },
    { ...validRequest, rider_capacity: 11 },
    { ...validRequest, near: { lat: 90, lng: 0 } },
    { ...validRequest, near: { lat: 0, lng: '1' } },
    { ...validRequest, riders: 0, restaurants: 0, customers: 0 },
  ];

  for (const body of invalidRequests) {
    const response = await request(enabledEvalApp)
      .post('/api/eval/actors')
      .send(body);
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, 'VALIDATION_ERROR');
  }
});

test(
  'creates usable actors, menu items, rider locations, and dispatch offers',
  integrationTestOptions,
  async () => {
    const response = await request(enabledEvalApp)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near,
        rider_capacity: 2,
      });

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body).sort(), ['customers', 'restaurants', 'riders']);
    assert.equal(response.body.riders.length, 1);
    assert.equal(response.body.restaurants.length, 1);
    assert.equal(response.body.customers.length, 1);

    const [rider] = response.body.riders;
    const [restaurant] = response.body.restaurants;
    const [customer] = response.body.customers;
    for (const actor of [rider, restaurant, customer]) {
      actorIds.add(actor.id);
    }
    riderIds.add(rider.id);

    assert.deepEqual(Object.keys(rider).sort(), ['capacity', 'id', 'token']);
    assert.deepEqual(Object.keys(restaurant).sort(), ['id', 'menu_items', 'token']);
    assert.deepEqual(Object.keys(customer).sort(), ['id', 'token']);
    assert.equal(rider.capacity, 2);
    assert.equal(restaurant.menu_items.length, 1);
    assert.deepEqual(Object.keys(restaurant.menu_items[0]).sort(), ['id', 'name', 'price']);
    assert.equal(restaurant.menu_items[0].name, 'Evaluation Meal');
    assert.equal(restaurant.menu_items[0].price, 100);
    assert.equal(Object.hasOwn(response.body, 'password'), false);
    assert.equal(Object.hasOwn(response.body, 'password_hash'), false);

    actorToken(rider, 'rider');
    actorToken(restaurant, 'restaurant');
    actorToken(customer, 'customer');

    const riderProfile = await pool.query(
      `SELECT capacity, availability_status
       FROM riders
       WHERE user_id = $1`,
      [rider.id],
    );
    assert.deepEqual(riderProfile.rows[0], {
      capacity: 2,
      availability_status: 'AVAILABLE',
    });

    const location = await redisConnection.geopos(RIDER_GEO_KEY, rider.id);
    assert.ok(location[0]);
    assert.ok(Math.abs(Number(location[0][0]) - near.lng) < 0.0001);
    assert.ok(Math.abs(Number(location[0][1]) - near.lat) < 0.0001);
    assert.ok((await redisConnection.ttl(riderOnlineKey(rider.id))) > 0);

    const locationUpdate = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ latitude: near.lat, longitude: near.lng });
    assert.equal(locationUpdate.status, 200);

    const orderResponse = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: restaurant.menu_items[0].id, quantity: 1 }],
      });
    assert.equal(orderResponse.status, 201);
    assert.equal(orderResponse.body.status, 'PLACED');
    assert.equal(orderResponse.body.total, restaurant.menu_items[0].price);
    orderId = orderResponse.body.id;

    webhookEventId = `eval-actors-test-${randomUUID()}`;
    const webhookBody = Buffer.from(JSON.stringify({
      id: webhookEventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderResponse.body.total },
    }));
    const paymentResponse = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signRawWebhookBody(webhookBody))
      .send(webhookBody.toString('utf8'));
    assert.equal(paymentResponse.status, 200);

    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    assert.equal(accepted.status, 200);

    dispatchWorker = createDispatchWorker();
    await dispatchWorker.waitUntilReady();
    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    assert.equal(ready.status, 200);

    const offer = await waitForOffer(rider, orderId);
    assert.equal(typeof offer.offer_id, 'string');
    assert.equal(offer.order_id, orderId);

    const acceptedOffer = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({});
    assert.equal(acceptedOffer.status, 200);
    assert.equal(acceptedOffer.body.status, 'ACCEPTED');
  },
);
