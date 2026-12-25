import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { backgroundQueue } from '../src/infrastructure/queue.js';
import { redisConnection } from '../src/infrastructure/redis.js';

after(async () => {
  await backgroundQueue.close();
  if (process.env.TEST_REDIS_URL) {
    await redisConnection.quit();
  } else {
    redisConnection.disconnect();
  }
  await pool.end();
});

test('Swagger UI loads at /docs and links the OpenAPI specification', async () => {
  const response = await request(app).get('/docs').redirects(1);

  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /text\/html/);
  assert.match(response.text, /Swagger UI/);
  assert.match(response.text, /swagger-ui-init\.js/);

  const initialization = await request(app).get('/docs/swagger-ui-init.js');
  assert.equal(initialization.status, 200);
  assert.match(initialization.text, /\/docs\/openapi\.json/);
});

test('OpenAPI JSON documents required APIs, authentication, and contract schemas', async () => {
  const response = await request(app).get('/docs/openapi.json');

  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /application\/json/);
  assert.equal(response.body.openapi, '3.0.3');
  assert.ok(response.body.components.securitySchemes.bearerAuth);
  assert.equal(response.body.components.securitySchemes.bearerAuth.type, 'http');
  assert.equal(response.body.components.securitySchemes.bearerAuth.scheme, 'bearer');
  assert.equal(response.body.components.securitySchemes.bearerAuth.bearerFormat, 'JWT');

  const requiredPaths = [
    '/api/restaurants/{id}/menu',
    '/api/restaurants/{id}/menu/{itemId}',
    '/api/orders',
    '/api/orders/{id}/status',
    '/api/riders/{id}/location',
    '/api/riders/{id}/offers/{offerId}/accept',
    '/api/riders/{id}/offers/{offerId}/reject',
    '/api/orders/{id}',
    '/api/orders/{id}/track',
    '/api/riders/{id}/offers',
    '/api/payments/webhook',
    '/api/support/ask',
    '/api/eval/actors',
    '/api/auth/register',
    '/api/auth/login',
    '/health',
  ];
  for (const path of requiredPaths) {
    assert.ok(response.body.paths[path], `Missing documented path ${path}`);
  }

  assert.deepEqual(
    response.body.components.schemas.OrderSummary.required,
    ['id', 'status', 'total'],
  );
  assert.deepEqual(
    response.body.components.schemas.RiderOffer.required,
    ['offer_id', 'order_id'],
  );
  assert.equal(response.body.paths['/api/orders'].post.parameters[0].name, 'Idempotency-Key');
  assert.ok(response.body.paths['/api/orders/{id}/track'].get.responses[200].content['text/event-stream']);
  assert.ok(response.body.paths['/api/orders/{id}/track'].get['x-sse-events'].eta_update);
  assert.ok(response.body.components.schemas.PaymentWebhookRequest);
  assert.ok(response.body.components.schemas.CreateMenuItemRequest);
  assert.ok(response.body.components.schemas.UpdateMenuItemRequest);
  assert.ok(response.body.components.schemas.MenuItem);
  assert.deepEqual(
    response.body.paths['/api/restaurants/{id}/menu'].get.security,
    [{ bearerAuth: [] }],
  );
  assert.ok(response.body.paths['/api/payments/webhook'].post.parameters.some(({ name }) => name === 'X-Signature'));
  assert.ok(response.body.components.schemas.SupportAnswer.properties.facts);
  assert.ok(response.body.components.schemas.EvalRestaurant.allOf[1].properties.menu_items);
  assert.equal(JSON.stringify(response.body).includes('whsec_aiopen_r2_test'), false);
});

test('existing health route remains reachable alongside documentation', async () => {
  const response = await request(app).get('/health');

  assert.ok([200, 503].includes(response.status));
  assert.deepEqual(Object.keys(response.body).sort(), ['checks', 'status']);
  assert.deepEqual(Object.keys(response.body.checks).sort(), ['database', 'redis']);
});
