import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import express from 'express';
import request from 'supertest';
import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { redisConnection } from '../src/infrastructure/redis.js';
import { findNearbyRiders } from '../src/modules/riders/service.js';
import riderRouter from '../src/modules/riders/routes.js';
import { errorHandler } from '../src/shared/error-handler.js';
import {
  removeRiderLocation,
  riderOnlineKey,
  RIDER_GEO_KEY,
  RIDER_LOCATION_TTL_SECONDS,
} from '../src/modules/riders/location-store.js';
import { createRiderFixture } from './helpers/rider-api.js';
import { tokenFor } from './helpers/order-api.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const hasTestRedis = Boolean(process.env.TEST_REDIS_URL);
const riderTestOptions = {
  skip: !hasTestDatabase
    ? 'Set TEST_DATABASE_URL to run rider integration tests'
    : !hasTestRedis
      ? 'Set TEST_REDIS_URL to run rider location integration tests'
      : false,
};
const riderTestApp = express();
riderTestApp.use(express.json());
riderTestApp.use('/api/riders', riderRouter);
riderTestApp.use(errorHandler);
const fixtureRiderIds = new Set();

async function createFixture() {
  const fixture = await createRiderFixture();
  fixtureRiderIds.add(fixture.rider.id);
  fixtureRiderIds.add(fixture.otherRider.id);
  return fixture;
}

async function updateLocation(riderId, actor, latitude = 37.7749, longitude = -122.4194) {
  return request(riderTestApp)
    .post(`/api/riders/${riderId}/location`)
    .set('Authorization', `Bearer ${tokenFor(actor)}`)
    .send({ latitude, longitude });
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
      const riders = await pool.query(
        `SELECT r.user_id
         FROM riders r
         JOIN users u ON u.id = r.user_id
         WHERE u.email LIKE 'phase5-test-%@example.com'`,
      );
      if (hasTestRedis) {
        await Promise.all(riders.rows.map(({ user_id }) => removeRiderLocation(user_id)));
      }
      await pool.query(
        "DELETE FROM users WHERE email LIKE 'phase5-test-%@example.com'",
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

afterEach(async () => {
  if (hasTestRedis) {
    await Promise.all([...fixtureRiderIds].map((riderId) => removeRiderLocation(riderId)));
  }
  fixtureRiderIds.clear();
});

test('accepts a rider location ping and stores one current Redis GEO location', riderTestOptions, async () => {
  const { rider } = await createFixture();
  const response = await updateLocation(rider.id, rider);

  assert.equal(response.status, 200);
  assert.equal(response.body.rider_id, rider.id);
  assert.equal(response.body.latitude, 37.7749);
  assert.equal(response.body.longitude, -122.4194);
  assert.equal(response.body.online, true);
  assert.ok(response.body.last_seen_at);

  const profile = await pool.query(
    'SELECT last_seen_at, updated_at FROM riders WHERE user_id = $1',
    [rider.id],
  );
  assert.ok(profile.rows[0].last_seen_at);
  assert.ok(profile.rows[0].updated_at >= profile.rows[0].last_seen_at);

  const location = await redisConnection.geopos(RIDER_GEO_KEY, rider.id);
  assert.ok(location[0]);
  assert.ok(Math.abs(Number(location[0][0]) - (-122.4194)) < 0.0001);
  assert.ok(Math.abs(Number(location[0][1]) - 37.7749) < 0.0001);
  const ttl = await redisConnection.ttl(riderOnlineKey(rider.id));
  assert.ok(ttl > 0 && ttl <= RIDER_LOCATION_TTL_SECONDS);
});

test('rejects invalid latitude and longitude without changing last_seen_at', riderTestOptions, async () => {
  const { rider } = await createFixture();
  const invalidLatitude = await updateLocation(rider.id, rider, 91, -122.4194);
  const invalidLongitude = await updateLocation(rider.id, rider, 37.7749, 181);

  assert.equal(invalidLatitude.status, 400);
  assert.equal(invalidLatitude.body.error.code, 'VALIDATION_ERROR');
  assert.equal(invalidLongitude.status, 400);
  assert.equal(invalidLongitude.body.error.code, 'VALIDATION_ERROR');

  const profile = await pool.query(
    'SELECT last_seen_at FROM riders WHERE user_id = $1',
    [rider.id],
  );
  assert.equal(profile.rows[0].last_seen_at, null);
});

test('requires authentication and prevents riders from updating another rider', riderTestOptions, async () => {
  const { rider, otherRider } = await createFixture();
  const unauthenticated = await request(riderTestApp)
    .post(`/api/riders/${rider.id}/location`)
    .send({ latitude: 37.7749, longitude: -122.4194 });
  const forbidden = await updateLocation(otherRider.id, rider);

  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.error.code, 'AUTHENTICATION_REQUIRED');
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');
});

test('allows an admin to update a rider location', riderTestOptions, async () => {
  const { rider, admin } = await createFixture();
  const response = await updateLocation(rider.id, admin, 40.7128, -74.006);

  assert.equal(response.status, 200);
  assert.equal(response.body.rider_id, rider.id);
  assert.equal(response.body.latitude, 40.7128);
});

test('finds nearby online riders by distance and excludes unavailable profiles', riderTestOptions, async () => {
  const { rider, otherRider } = await createFixture();
  await updateLocation(rider.id, rider, 37.7749, -122.4194);
  await updateLocation(otherRider.id, otherRider, 37.7759, -122.4194);

  const nearby = await findNearbyRiders(37.7749, -122.4194, 500);
  assert.equal(nearby.length, 2);
  assert.equal(nearby[0].rider_id, rider.id);
  assert.ok(nearby[0].distance_meters <= 1);
  assert.ok(nearby[1].distance_meters > 100 && nearby[1].distance_meters < 120);
  assert.equal(nearby[0].capacity, 2);

  await pool.query(
    "UPDATE riders SET availability_status = 'BUSY' WHERE user_id = $1",
    [otherRider.id],
  );
  const eligible = await findNearbyRiders(37.7749, -122.4194, 500);
  assert.deepEqual(eligible.map(({ rider_id }) => rider_id), [rider.id]);
});

test('marks a rider offline after the 60-second location TTL and excludes stale GEO members', riderTestOptions, async () => {
  const { rider } = await createFixture();
  await updateLocation(rider.id, rider);

  assert.ok((await redisConnection.ttl(riderOnlineKey(rider.id))) <= RIDER_LOCATION_TTL_SECONDS);
  await redisConnection.pexpire(riderOnlineKey(rider.id), 20);
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(await redisConnection.exists(riderOnlineKey(rider.id)), 0);
  assert.deepEqual(await findNearbyRiders(37.7749, -122.4194, 500), []);
  assert.equal(await redisConnection.zscore(RIDER_GEO_KEY, rider.id), null);
});
