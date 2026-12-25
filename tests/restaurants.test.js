import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import request from 'supertest';
import { app } from '../src/app.js';
import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { backgroundQueue } from '../src/infrastructure/queue.js';
import { redisConnection } from '../src/infrastructure/redis.js';
import { createAccessToken } from '../src/modules/auth/service.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const databaseTestOptions = {
  skip: hasTestDatabase ? false : 'Set TEST_DATABASE_URL to run restaurant integration tests',
};
const testEmailPattern = 'phase10c-test-%@example.com';

async function createUser(role, name = `Phase 10C ${role}`) {
  const result = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ($1, $2, 'test-only-hash', $3)
     RETURNING id, name, email, role`,
    [name, `phase10c-test-${randomUUID()}@example.com`, role],
  );
  return result.rows[0];
}

async function createFixture() {
  const customer = await createUser('customer');
  const restaurant = await createUser('restaurant');
  const otherRestaurant = await createUser('restaurant');
  const rider = await createUser('rider');
  const admin = await createUser('admin');

  await Promise.all([
    pool.query('INSERT INTO restaurants (id) VALUES ($1), ($2)', [
      restaurant.id,
      otherRestaurant.id,
    ]),
    pool.query('INSERT INTO riders (user_id) VALUES ($1)', [rider.id]),
  ]);
  const menuResult = await pool.query(
    `INSERT INTO menu_items (restaurant_id, name, price)
     VALUES ($1, 'Phase 10C Bowl', 12.50)
     RETURNING id, name, price`,
    [restaurant.id],
  );

  return {
    customer,
    restaurant,
    otherRestaurant,
    rider,
    admin,
    menuItem: menuResult.rows[0],
  };
}

function auth(actor) {
  return `Bearer ${createAccessToken(actor)}`;
}

function menuRequest(method, path, actor, body) {
  let call = request(app)[method](path).set('Authorization', auth(actor));
  if (body !== undefined) {
    call = call.send(body);
  }
  return call;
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
           WHERE customer_id IN (SELECT id FROM users WHERE email LIKE $1)
              OR restaurant_id IN (SELECT id FROM users WHERE email LIKE $1)
         )`,
        [testEmailPattern],
      );
      await pool.query(
        `DELETE FROM orders
         WHERE customer_id IN (SELECT id FROM users WHERE email LIKE $1)
            OR restaurant_id IN (SELECT id FROM users WHERE email LIKE $1)`,
        [testEmailPattern],
      );
      await pool.query('DELETE FROM users WHERE email LIKE $1', [testEmailPattern]);
    }
  } finally {
    await backgroundQueue.close();
    if (process.env.TEST_REDIS_URL) {
      await redisConnection.quit();
    } else {
      redisConnection.disconnect();
    }
    await pool.end();
  }
});

test('restaurant registration creates its profile and preserves login tokens', databaseTestOptions, async () => {
  const email = `phase10c-test-${randomUUID()}@example.com`;
  const password = 'a-safe-test-password';
  const registration = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Registered Restaurant', email, password, role: 'restaurant' });

  assert.equal(registration.status, 201);
  assert.equal(registration.body.user.role, 'restaurant');
  assert.equal(Object.hasOwn(registration.body.user, 'password_hash'), false);

  const profile = await pool.query(
    `SELECT r.id, r.latitude, r.longitude
     FROM restaurants r
     JOIN users u ON u.id = r.id
     WHERE u.email = $1`,
    [email],
  );
  assert.equal(profile.rowCount, 1);
  assert.equal(profile.rows[0].latitude, null);
  assert.equal(profile.rows[0].longitude, null);

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email, password });
  assert.equal(login.status, 200);
  const menu = await request(app)
    .post(`/api/restaurants/${registration.body.user.id}/menu`)
    .set('Authorization', `Bearer ${login.body.token}`)
    .send({ name: 'Registered Item', price: 4.25 });
  assert.equal(menu.status, 201);
  assert.equal(menu.body.is_active, true);
});

test('restaurant profile creation failure rolls back the user registration', databaseTestOptions, async () => {
  const email = `phase10c-test-rollback-${randomUUID()}@example.com`;
  await pool.query(`
    CREATE OR REPLACE FUNCTION phase10c_fail_restaurant_profile()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'injected restaurant profile failure';
    END;
    $$
  `);
  await pool.query(`
    CREATE TRIGGER phase10c_fail_restaurant_profile
    BEFORE INSERT ON restaurants
    FOR EACH ROW EXECUTE FUNCTION phase10c_fail_restaurant_profile()
  `);

  try {
    const response = await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Rollback Restaurant',
        email,
        password: 'a-safe-test-password',
        role: 'restaurant',
      });

    assert.equal(response.status, 500);
    const user = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    assert.equal(user.rowCount, 0);
  } finally {
    await pool.query('DROP TRIGGER IF EXISTS phase10c_fail_restaurant_profile ON restaurants');
    await pool.query('DROP FUNCTION IF EXISTS phase10c_fail_restaurant_profile()');
  }
});

test('restaurant can create and list menu items', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const created = await menuRequest(
    'post',
    `/api/restaurants/${fixture.restaurant.id}/menu`,
    fixture.restaurant,
    { name: '  Tomato Pasta  ', price: 8.75 },
  );
  const listed = await menuRequest(
    'get',
    `/api/restaurants/${fixture.restaurant.id}/menu`,
    fixture.restaurant,
  );

  assert.equal(created.status, 201);
  assert.equal(created.body.name, 'Tomato Pasta');
  assert.equal(created.body.price, 8.75);
  assert.equal(created.body.is_active, true);
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.body.items.map(({ name }) => name),
    ['Phase 10C Bowl', 'Tomato Pasta'],
  );
});

test('restaurant can update and deactivate menu items without deleting them', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const updated = await menuRequest(
    'patch',
    `/api/restaurants/${fixture.restaurant.id}/menu/${fixture.menuItem.id}`,
    fixture.restaurant,
    { name: 'Updated Bowl', price: 15.25, is_active: true },
  );
  const deactivated = await menuRequest(
    'delete',
    `/api/restaurants/${fixture.restaurant.id}/menu/${fixture.menuItem.id}`,
    fixture.restaurant,
  );
  const stored = await pool.query(
    'SELECT name, price::text, is_active FROM menu_items WHERE id = $1',
    [fixture.menuItem.id],
  );

  assert.equal(updated.status, 200);
  assert.equal(updated.body.name, 'Updated Bowl');
  assert.equal(updated.body.price, 15.25);
  assert.equal(deactivated.status, 200);
  assert.equal(deactivated.body.is_active, false);
  assert.deepEqual(stored.rows[0], {
    name: 'Updated Bowl',
    price: '15.25',
    is_active: false,
  });
});

test('menu routes reject customers and riders', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const path = `/api/restaurants/${fixture.restaurant.id}/menu`;
  const customer = await menuRequest('get', path, fixture.customer);
  const rider = await menuRequest('post', path, fixture.rider, {
    name: 'Unauthorized Item',
    price: 1,
  });

  assert.equal(customer.status, 403);
  assert.equal(customer.body.error.code, 'FORBIDDEN');
  assert.equal(rider.status, 403);
  assert.equal(rider.body.error.code, 'FORBIDDEN');
});

test('restaurant cannot manage another restaurant menu or modify its items', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const anotherMenu = await menuRequest(
    'post',
    `/api/restaurants/${fixture.otherRestaurant.id}/menu`,
    fixture.otherRestaurant,
    { name: 'Other Bowl', price: 9 },
  );
  const differentRestaurant = await menuRequest(
    'patch',
    `/api/restaurants/${fixture.otherRestaurant.id}/menu/${fixture.menuItem.id}`,
    fixture.otherRestaurant,
    { price: 1 },
  );
  const differentOwner = await menuRequest(
    'delete',
    `/api/restaurants/${fixture.otherRestaurant.id}/menu/${anotherMenu.body.id}`,
    fixture.restaurant,
  );

  assert.equal(anotherMenu.status, 201);
  assert.equal(differentRestaurant.status, 404);
  assert.equal(differentRestaurant.body.error.code, 'MENU_ITEM_NOT_FOUND');
  assert.equal(differentOwner.status, 403);
  assert.equal(differentOwner.body.error.code, 'FORBIDDEN');

  const state = await pool.query(
    'SELECT is_active FROM menu_items WHERE id = $1',
    [fixture.menuItem.id],
  );
  assert.equal(state.rows[0].is_active, true);
});

test('admin can manage a restaurant menu', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const created = await menuRequest(
    'post',
    `/api/restaurants/${fixture.restaurant.id}/menu`,
    fixture.admin,
    { name: 'Admin Added Item', price: 3.5 },
  );
  const updated = await menuRequest(
    'patch',
    `/api/restaurants/${fixture.restaurant.id}/menu/${created.body.id}`,
    fixture.admin,
    { is_active: false },
  );

  assert.equal(created.status, 201);
  assert.equal(updated.status, 200);
  assert.equal(updated.body.is_active, false);
});

test('menu writes validate names, prices, and availability', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const path = `/api/restaurants/${fixture.restaurant.id}/menu`;
  const invalidBodies = [
    { name: ' ', price: 2 },
    { name: 'Valid', price: 0 },
    { name: 'Valid', price: 1.001 },
    { name: 'Valid', price: 1, is_active: 'yes' },
  ];

  for (const body of invalidBodies) {
    const response = await menuRequest('post', path, fixture.restaurant, body);
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, 'VALIDATION_ERROR');
  }
});

test('inactive menu items cannot be ordered', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const deactivated = await menuRequest(
    'delete',
    `/api/restaurants/${fixture.restaurant.id}/menu/${fixture.menuItem.id}`,
    fixture.restaurant,
  );
  const order = await request(app)
    .post('/api/orders')
    .set('Authorization', auth(fixture.customer))
    .set('Idempotency-Key', randomUUID())
    .send({
      restaurant_id: fixture.restaurant.id,
      items: [{ menu_item_id: fixture.menuItem.id, quantity: 1 }],
    });

  assert.equal(deactivated.status, 200);
  assert.equal(order.status, 400);
  assert.equal(order.body.error.code, 'INVALID_MENU_ITEMS');
});

test('menu changes do not alter existing order item snapshots', databaseTestOptions, async () => {
  const fixture = await createFixture();
  const orderResponse = await request(app)
    .post('/api/orders')
    .set('Authorization', auth(fixture.customer))
    .set('Idempotency-Key', randomUUID())
    .send({
      restaurant_id: fixture.restaurant.id,
      items: [{ menu_item_id: fixture.menuItem.id, quantity: 2 }],
    });
  assert.equal(orderResponse.status, 201);

  const changedMenu = await menuRequest(
    'patch',
    `/api/restaurants/${fixture.restaurant.id}/menu/${fixture.menuItem.id}`,
    fixture.restaurant,
    { name: 'New Menu Name', price: 99 },
  );
  const order = await request(app)
    .get(`/api/orders/${orderResponse.body.id}`)
    .set('Authorization', auth(fixture.customer));

  assert.equal(changedMenu.status, 200);
  assert.equal(order.status, 200);
  assert.equal(order.body.total, 25);
  assert.deepEqual(
    order.body.items.map(({ name, unit_price, quantity, line_total }) => ({
      name,
      unit_price,
      quantity,
      line_total,
    })),
    [{ name: 'Phase 10C Bowl', unit_price: 12.5, quantity: 2, line_total: 25 }],
  );
});
