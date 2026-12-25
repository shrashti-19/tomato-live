import 'dotenv/config';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';

const simulatorOptions = parseSimulatorOptions(process.argv.slice(2));
if (!simulatorOptions) {
  process.exit(0);
}

const loadDatabaseUrl = required('LOAD_TEST_DATABASE_URL');
const loadRedisUrl = required('LOAD_TEST_REDIS_URL');
const runId = randomUUID();
const fixturePrefix = `phase9-${runId}`;
const queueBase = process.env.LOAD_TEST_QUEUE_NAME?.trim() || 'tomato-live-load';
const { orderCount, riderCount, timeoutSeconds } = simulatorOptions;

assertDedicatedDatabase(loadDatabaseUrl);
assertDedicatedRedis(loadRedisUrl);
process.env.DATABASE_URL = loadDatabaseUrl;
process.env.REDIS_URL = loadRedisUrl;
process.env.QUEUE_NAME = `${queueBase}-${runId}`;

const [
  { app },
  { env },
  { pool },
  { runMigrations },
  { redisConnection },
  { backgroundQueue },
  { createDispatchWorker },
  { startDispatchOutboxRelay },
  { createSuccessEvent, signRawWebhookBody },
  { removeRiderLocation },
] = await Promise.all([
  import('../src/app.js'),
  import('../src/config/env.js'),
  import('../src/db/pool.js'),
  import('../src/db/run-migrations.js'),
  import('../src/infrastructure/redis.js'),
  import('../src/infrastructure/queue.js'),
  import('../src/modules/dispatch/worker.js'),
  import('../src/modules/dispatch/outbox.js'),
  import('../src/modules/payments/mock-provider.js'),
  import('../src/modules/riders/location-store.js'),
]);

const restaurantCount = 10;
const capacityPerRider = 2;
const apiConcurrency = 25;
const assignmentTimeoutMs = timeoutSeconds * 1000;
const baseLocation = { latitude: 37.7749, longitude: -122.4194 };
const startedAt = Date.now();
const simulationDeadline = startedAt + assignmentTimeoutMs;
const riderIds = [];
let fixtureDatabasePrepared = false;
let loadCustomerId;
let server;
let dispatchWorker;
let stopOutboxRelay;
let locationTimer;
let locationUpdateError;
let locationUpdatePromise = null;
let latestMetrics;
let simulationError;
const observedCapacityViolationRiders = new Set();

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseCount(value, name, minimum, maximum) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function parseSimulatorOptions(args) {
  const optionNames = new Map([
    ['--riders', 'riderCount'],
    ['--orders', 'orderCount'],
    ['--timeout-seconds', 'timeoutSeconds'],
  ]);
  const values = {
    riderCount: process.env.LOAD_TEST_RIDERS ?? '100',
    orderCount: process.env.LOAD_TEST_ORDERS ?? '200',
    timeoutSeconds: process.env.LOAD_TEST_TIMEOUT_SECONDS ?? '180',
  };

  for (let index = 0; index < args.length; index += 1) {
    const equalsIndex = args[index].indexOf('=');
    const option = equalsIndex < 0 ? args[index] : args[index].slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : args[index].slice(equalsIndex + 1);
    if (option === '--help') {
      console.log([
        'Usage: npm run simulate:dispatch -- [options]',
        '',
        'Options:',
        '  --riders <count>          1..100 (default: 100)',
        '  --orders <count>          1..1000 (default: 200)',
        '  --timeout-seconds <secs>  1..600 (default: 180)',
        '',
        'The load database and Redis database must be separately configured.',
      ].join('\n'));
      return null;
    }

    const key = optionNames.get(option);
    if (!key) {
      throw new Error(`Unknown simulator option: ${option}`);
    }
    const value = inlineValue ?? args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${option} requires a value`);
    }
    if (inlineValue === undefined) {
      index += 1;
    }
    values[key] = value;
  }

  return {
    riderCount: parseCount(values.riderCount, 'riders', 1, 100),
    orderCount: parseCount(values.orderCount, 'orders', 1, 1000),
    timeoutSeconds: parseCount(values.timeoutSeconds, 'timeout-seconds', 1, 600),
  };
}

function databaseIdentity(value) {
  const url = new URL(value);
  return `${url.hostname}:${url.port || '5432'}${decodeURIComponent(url.pathname)}`;
}

function redisIdentity(value) {
  const url = new URL(value);
  return `${url.hostname}:${url.port || '6379'}${url.pathname}`;
}

function assertDedicatedDatabase(value) {
  const databaseName = decodeURIComponent(new URL(value).pathname.slice(1));
  if (!databaseName.toLowerCase().includes('load')) {
    throw new Error('LOAD_TEST_DATABASE_URL must point to a dedicated database with "load" in its name');
  }

  for (const existingUrl of [process.env.DATABASE_URL, process.env.TEST_DATABASE_URL]) {
    if (existingUrl && databaseIdentity(existingUrl) === databaseIdentity(value)) {
      throw new Error('Load simulation cannot use the development or integration-test database');
    }
  }
}

function assertDedicatedRedis(value) {
  const url = new URL(value);
  if (!/^\/[1-9]\d*$/.test(url.pathname)) {
    throw new Error('LOAD_TEST_REDIS_URL must select a non-default Redis database, for example /2');
  }

  for (const existingUrl of [process.env.REDIS_URL, process.env.TEST_REDIS_URL]) {
    if (existingUrl && redisIdentity(existingUrl) === redisIdentity(value)) {
      throw new Error('Load simulation cannot use the development or integration-test Redis database');
    }
  }
}

function makeToken(actor) {
  return jwt.sign(
    { role: actor.role },
    env.jwtSecret,
    {
      algorithm: 'HS256',
      subject: actor.id,
      expiresIn: '6h',
    },
  );
}

function zoneLocation(index) {
  const columns = 5;
  const row = Math.floor(index / columns);
  const column = index % columns;
  return {
    latitude: baseLocation.latitude + (row - 0.5) * 0.006,
    longitude: baseLocation.longitude + (column - 2) * 0.006,
  };
}

function riderLocation(rider, step) {
  const offset = (step % 5) * 0.0001;
  return {
    latitude: rider.location.latitude + offset,
    longitude: rider.location.longitude - offset,
  };
}

async function mapWithConcurrency(items, concurrency, callback) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let failure;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (!failure) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) {
          return;
        }
        try {
          results[index] = await callback(items[index], index);
        } catch (error) {
          failure = error;
        }
      }
    },
  );
  await Promise.all(workers);
  if (failure) {
    throw failure;
  }
  return results;
}

function describeResponse(path, response, body) {
  const detail = body?.error?.code
    ? `${body.error.code}: ${body.error.message}`
    : `HTTP ${response.status}`;
  return new Error(`${path} failed: ${detail}`);
}

async function callApi(baseUrl, path, actor, method = 'GET', body, extraHeaders = {}) {
  const headers = {
    Authorization: `Bearer ${makeToken(actor)}`,
    ...extraHeaders,
  };
  const options = { method, headers, signal: AbortSignal.timeout(20000) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  const response = await fetch(`${baseUrl}${path}`, options);
  const responseText = await response.text();
  const responseBody = responseText ? JSON.parse(responseText) : null;
  if (!response.ok) {
    throw describeResponse(path, response, responseBody);
  }
  return responseBody;
}

async function callWebhook(baseUrl, order, eventId) {
  const event = createSuccessEvent(order.id, order.total, eventId);
  const rawBody = Buffer.from(JSON.stringify(event));
  const response = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signRawWebhookBody(rawBody),
    },
    body: rawBody,
    signal: AbortSignal.timeout(20000),
  });
  const responseText = await response.text();
  const body = responseText ? JSON.parse(responseText) : null;
  if (!response.ok) {
    throw describeResponse('/api/payments/webhook', response, body);
  }
  return body;
}

async function createFixtures() {
  const passwordHash = await bcrypt.hash(randomUUID(), 10);
  const client = await pool.connect();
  const ridersToInsert = [];
  try {
    await client.query('BEGIN');

    const customerResult = await client.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'customer')
       RETURNING id`,
      ['Phase 9 Load Customer', `${fixturePrefix}-customer@example.com`, passwordHash],
    );
    const adminResult = await client.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ($1, $2, $3, 'admin')
       RETURNING id`,
      ['Phase 9 Load Admin', `${fixturePrefix}-admin@example.com`, passwordHash],
    );
    const restaurantEmails = Array.from(
      { length: restaurantCount },
      (_value, index) => `${fixturePrefix}-restaurant-${String(index).padStart(2, '0')}@example.com`,
    );
    const restaurantUsers = await client.query(
      `INSERT INTO users (name, email, password_hash, role)
       SELECT 'Phase 9 Load Restaurant', email, $2, 'restaurant'
       FROM unnest($1::text[]) AS entries(email)
       RETURNING id, email`,
      [restaurantEmails, passwordHash],
    );
    const restaurantByEmail = new Map(
      restaurantUsers.rows.map((restaurant) => [restaurant.email, restaurant]),
    );
    const restaurants = [];
    for (let index = 0; index < restaurantCount; index += 1) {
      const email = restaurantEmails[index];
      const user = restaurantByEmail.get(email);
      const location = zoneLocation(index);
      await client.query(
        `INSERT INTO restaurants (id, latitude, longitude)
         VALUES ($1, $2, $3)`,
        [user.id, location.latitude, location.longitude],
      );
      const menuItem = await client.query(
        `INSERT INTO menu_items (restaurant_id, name, price)
         VALUES ($1, 'Load Test Meal', 10.00)
         RETURNING id`,
        [user.id],
      );
      restaurants.push({
        id: user.id,
        role: 'restaurant',
        token: makeToken({ id: user.id, role: 'restaurant' }),
        location,
        menuItemId: menuItem.rows[0].id,
      });
    }

    const riderEmails = Array.from(
      { length: riderCount },
      (_value, index) => `${fixturePrefix}-rider-${String(index).padStart(3, '0')}@example.com`,
    );
    const riderUsers = await client.query(
      `INSERT INTO users (name, email, password_hash, role)
       SELECT 'Phase 9 Load Rider', email, $2, 'rider'
       FROM unnest($1::text[]) AS entries(email)
       RETURNING id, email`,
      [riderEmails, passwordHash],
    );
    const riderByEmail = new Map(riderUsers.rows.map((rider) => [rider.email, rider]));
    for (let index = 0; index < riderCount; index += 1) {
      const email = riderEmails[index];
      const user = riderByEmail.get(email);
      const rider = {
        id: user.id,
        role: 'rider',
        token: makeToken({ id: user.id, role: 'rider' }),
        location: zoneLocation(index % restaurantCount),
      };
      ridersToInsert.push(rider);
    }
    await client.query(
      `INSERT INTO riders (user_id, capacity, availability_status)
       SELECT user_id, $2, 'AVAILABLE'
       FROM unnest($1::uuid[]) AS entries(user_id)`,
      [ridersToInsert.map((rider) => rider.id), capacityPerRider],
    );

    await client.query('COMMIT');
    riderIds.push(...ridersToInsert.map((rider) => rider.id));
    fixtureDatabasePrepared = true;
    return {
      customer: {
        id: customerResult.rows[0].id,
        role: 'customer',
        token: makeToken({ id: customerResult.rows[0].id, role: 'customer' }),
      },
      admin: {
        id: adminResult.rows[0].id,
        role: 'admin',
        token: makeToken({ id: adminResult.rows[0].id, role: 'admin' }),
      },
      restaurants,
      riders: ridersToInsert,
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Load simulator fixture rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function pingRiders(baseUrl, riders, step) {
  await mapWithConcurrency(riders, apiConcurrency * 2, async (rider) => {
    const location = riderLocation(rider, step);
    await callApi(
      baseUrl,
      `/api/riders/${rider.id}/location`,
      rider,
      'POST',
      location,
    );
  });
}

async function createOrders(baseUrl, customer, restaurants) {
  return mapWithConcurrency(
    Array.from({ length: orderCount }, (_value, index) => index),
    apiConcurrency,
    async (index) => {
      const restaurant = restaurants[index % restaurants.length];
      const body = await callApi(
        baseUrl,
        '/api/orders',
        customer,
        'POST',
        {
          restaurant_id: restaurant.id,
          items: [{ menu_item_id: restaurant.menuItemId, quantity: 1 }],
        },
        { 'Idempotency-Key': `${fixturePrefix}-order-${index}` },
      );
      return { ...body, restaurant };
    },
  );
}

async function payAndAcceptOrders(baseUrl, orders, startingIndex) {
  await mapWithConcurrency(orders, apiConcurrency, (order, index) => (
    callWebhook(
      baseUrl,
      order,
      `${fixturePrefix}-payment-${startingIndex + index}`,
    )
  ));
  await mapWithConcurrency(orders, apiConcurrency, (order) => (
    callApi(
      baseUrl,
      `/api/orders/${order.id}/status`,
      order.restaurant,
      'POST',
      { status: 'ACCEPTED' },
    )
  ));
}

async function readyOrders(baseUrl, orders) {
  await mapWithConcurrency(orders, apiConcurrency, (order) => (
    callApi(
      baseUrl,
      `/api/orders/${order.id}/status`,
      order.restaurant,
      'POST',
      { status: 'READY' },
    )
  ));
}

async function completeAssignedOrders(baseUrl, admin, orders) {
  await mapWithConcurrency(orders, apiConcurrency, (order) => (
    callApi(
      baseUrl,
      `/api/orders/${order.id}/status`,
      admin,
      'POST',
      { status: 'PICKED_UP' },
    )
  ));
  await mapWithConcurrency(orders, apiConcurrency, (order) => (
    callApi(
      baseUrl,
      `/api/orders/${order.id}/status`,
      admin,
      'POST',
      { status: 'DELIVERED' },
    )
  ));
}

async function acceptPendingOffers(baseUrl, riders, handledOfferIds) {
  const offersByRider = await mapWithConcurrency(
    riders,
    apiConcurrency * 2,
    (rider) => callApi(baseUrl, `/api/riders/${rider.id}/offers`, rider),
  );
  const pending = [];
  offersByRider.forEach((result, index) => {
    for (const offer of result.offers) {
      if (!handledOfferIds.has(offer.offer_id)) {
        handledOfferIds.add(offer.offer_id);
        pending.push({ rider: riders[index], offer });
      }
    }
  });

  let successfulAcceptances = 0;
  await mapWithConcurrency(pending, apiConcurrency, async ({ rider, offer }) => {
    const path = `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`;
    const headers = { Authorization: `Bearer ${makeToken(rider)}` };
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(20000),
    });
    const responseText = await response.text();
    const body = responseText ? JSON.parse(responseText) : null;
    if (response.status === 200) {
      successfulAcceptances += 1;
      return;
    }
    if (response.status === 409) {
      return;
    }
    throw describeResponse(path, response, body);
  });
  return successfulAcceptances;
}

async function waitForAssignments(baseUrl, actors, orders, handledOfferIds) {
  const orderIds = orders.map(({ id }) => id);
  const deadline = Math.min(Date.now() + assignmentTimeoutMs, simulationDeadline);
  let assigned = 0;
  while (Date.now() < deadline && assigned < orders.length) {
    await acceptPendingOffers(baseUrl, actors.riders, handledOfferIds);
    const result = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM orders
       WHERE customer_id = $1
         AND id = ANY($2::uuid[])
         AND assigned_rider_id IS NOT NULL`,
      [actors.customer.id, orderIds],
    );
    assigned = result.rows[0].count;
    if (assigned < orders.length) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  return assigned;
}

function percentile(sortedValues, quantile) {
  if (sortedValues.length === 0) {
    return null;
  }
  const position = (sortedValues.length - 1) * quantile;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) {
    return sortedValues[lower];
  }
  const fraction = position - lower;
  return sortedValues[lower]
    + (sortedValues[upper] - sortedValues[lower]) * fraction;
}

async function collectCapacityViolationRiders(customerId) {
  const result = await pool.query(
    `SELECT r.user_id
     FROM riders r
     JOIN orders o ON o.assigned_rider_id = r.user_id
     WHERE r.user_id = ANY($1::uuid[])
       AND o.customer_id = $2
       AND o.status IN ('READY', 'PICKED_UP')
     GROUP BY r.user_id, r.capacity
     HAVING COUNT(o.id) > r.capacity`,
    [riderIds, customerId],
  );
  return result.rows.map(({ user_id }) => user_id);
}

async function collectMetrics(customerId, durationSeconds, observedCapacityViolationRiders) {
  const counts = await pool.query(
    `SELECT
       COUNT(*)::int AS orders_created,
       COUNT(*) FILTER (
         WHERE dispatch_status IN ('OFFERED', 'ASSIGNED', 'NO_RIDERS')
            OR EXISTS (
              SELECT 1
              FROM rider_offers ro
              WHERE ro.order_id = orders.id
            )
       )::int AS orders_dispatched,
       COUNT(*) FILTER (
         WHERE assigned_rider_id IS NOT NULL
       )::int AS successful_assignments,
       COUNT(*) FILTER (
         WHERE assigned_rider_id IS NULL
       )::int AS unassigned_orders
     FROM orders
     WHERE customer_id = $1`,
    [customerId],
  );
  const duplicateAssignments = await pool.query(
    `SELECT COUNT(*)::int AS count
     FROM (
       SELECT ro.order_id
       FROM rider_offers ro
       JOIN orders o ON o.id = ro.order_id
       WHERE o.customer_id = $1 AND ro.status = 'ACCEPTED'
       GROUP BY ro.order_id
       HAVING COUNT(*) > 1
     ) duplicates`,
    [customerId],
  );
  const capacityViolations = await pool.query(
    `SELECT r.user_id
     FROM riders r
     JOIN orders o ON o.assigned_rider_id = r.user_id
     WHERE r.user_id = ANY($1::uuid[])
       AND o.customer_id = $2
       AND o.status IN ('READY', 'PICKED_UP')
     GROUP BY r.user_id, r.capacity
     HAVING COUNT(o.id) > r.capacity`,
    [riderIds, customerId],
  );
  const latencies = await pool.query(
    `SELECT EXTRACT(EPOCH FROM (o.assigned_at - ready_event.created_at)) * 1000 AS latency_ms
     FROM orders o
     JOIN LATERAL (
       SELECT created_at
       FROM order_events
       WHERE order_id = o.id AND to_status = 'READY'
       ORDER BY id DESC
       LIMIT 1
     ) ready_event ON TRUE
     WHERE o.customer_id = $1 AND o.assigned_at IS NOT NULL`,
    [customerId],
  );
  const sortedLatencies = latencies.rows
    .map(({ latency_ms }) => Number(latency_ms))
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  const metrics = counts.rows[0];
  const capacityViolationRiderIds = new Set([
    ...observedCapacityViolationRiders,
    ...capacityViolations.rows.map(({ user_id }) => user_id),
  ]);
  const targetMet = durationSeconds <= timeoutSeconds
    && metrics.orders_created === orderCount
    && metrics.orders_dispatched === orderCount
    && metrics.successful_assignments === orderCount
    && metrics.unassigned_orders === 0
    && duplicateAssignments.rows[0].count === 0
    && capacityViolationRiderIds.size === 0;

  return {
    orders_expected: orderCount,
    riders: riderCount,
    rider_capacity: capacityPerRider,
    timeout_seconds: timeoutSeconds,
    orders_created: metrics.orders_created,
    orders_dispatched: metrics.orders_dispatched,
    successful_assignments: metrics.successful_assignments,
    unassigned_orders: metrics.unassigned_orders,
    duplicate_assignments: duplicateAssignments.rows[0].count,
    rider_capacity_violations: capacityViolationRiderIds.size,
    dispatch_latency_ms: {
      sample_size: sortedLatencies.length,
      p50: percentile(sortedLatencies, 0.5),
      p95: percentile(sortedLatencies, 0.95),
      p99: percentile(sortedLatencies, 0.99),
    },
    simulation_duration_seconds: durationSeconds,
    within_120_seconds: durationSeconds <= 120,
    target_met: targetMet,
  };
}

async function cleanupFixtures() {
  const emailPattern = `${fixturePrefix}-%@example.com`;
  await pool.query(
    `DELETE FROM webhook_events
     WHERE event_id LIKE $1
        OR order_id IN (
          SELECT id FROM orders
          WHERE customer_id IN (SELECT id FROM users WHERE email LIKE $1)
             OR restaurant_id IN (SELECT id FROM users WHERE email LIKE $1)
        )`,
    [`${fixturePrefix}-payment-%`],
  );
  await pool.query(
    `DELETE FROM orders
     WHERE customer_id IN (SELECT id FROM users WHERE email LIKE $1)
        OR restaurant_id IN (SELECT id FROM users WHERE email LIKE $1)`,
    [emailPattern],
  );
  await pool.query('DELETE FROM users WHERE email LIKE $1', [emailPattern]);
}

async function closeServer() {
  if (!server) {
    return;
  }
  const closed = new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  server.closeAllConnections();
  await closed;
}

async function runSimulation() {
  const client = await pool.connect();
  try {
    await runMigrations(client);
  } finally {
    client.release();
  }

  const actors = await createFixtures();
  loadCustomerId = actors.customer.id;
  const httpServer = createServer(app);
  server = httpServer;
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  dispatchWorker = createDispatchWorker();
  await dispatchWorker.waitUntilReady();
  stopOutboxRelay = startDispatchOutboxRelay();

  await pingRiders(baseUrl, actors.riders, 0);
  await pingRiders(baseUrl, actors.riders, 1);
  let movementStep = 1;
  locationTimer = setInterval(() => {
    if (locationUpdatePromise) {
      return;
    }
    movementStep += 1;
    locationUpdatePromise = pingRiders(baseUrl, actors.riders, movementStep)
      .catch((error) => {
        locationUpdateError = error;
      })
      .finally(() => {
        locationUpdatePromise = null;
      });
  }, 5000);
  locationTimer.unref();

  const orders = await createOrders(baseUrl, actors.customer, actors.restaurants);
  const handledOfferIds = new Set();
  const batchSize = riderCount * capacityPerRider;
  for (let offset = 0; offset < orders.length; offset += batchSize) {
    const batch = orders.slice(offset, offset + batchSize);
    await payAndAcceptOrders(baseUrl, batch, offset);
    await readyOrders(baseUrl, batch);
    const assigned = await waitForAssignments(
      baseUrl,
      actors,
      batch,
      handledOfferIds,
    );
    for (const riderId of await collectCapacityViolationRiders(actors.customer.id)) {
      observedCapacityViolationRiders.add(riderId);
    }

    if (assigned !== batch.length) {
      break;
    }
    if (offset + batch.length < orders.length) {
      await completeAssignedOrders(baseUrl, actors.admin, batch);
    }
  }

  if (locationUpdateError) {
    throw locationUpdateError;
  }
  latestMetrics = await collectMetrics(
    actors.customer.id,
    (Date.now() - startedAt) / 1000,
    observedCapacityViolationRiders,
  );
  console.log(JSON.stringify({ run_id: runId, ...latestMetrics }, null, 2));

  if (!latestMetrics.target_met) {
    process.exitCode = 1;
  }
}

async function cleanup() {
  const errors = [];
  const attempt = async (label, operation) => {
    try {
      await operation();
    } catch (error) {
      errors.push(new Error(`${label}: ${error.message}`, { cause: error }));
    }
  };

  if (locationTimer) {
    clearInterval(locationTimer);
  }
  if (locationUpdatePromise) {
    await attempt('Waiting for rider location updates', () => locationUpdatePromise);
  }
  if (stopOutboxRelay) {
    stopOutboxRelay();
  }
  if (dispatchWorker) {
    await attempt('Closing dispatch worker', () => dispatchWorker.close());
  }
  await attempt('Closing HTTP server', closeServer);
  if (riderIds.length > 0) {
    await attempt(
      'Removing rider locations',
      () => Promise.all(riderIds.map((riderId) => removeRiderLocation(riderId))),
    );
  }
  if (fixtureDatabasePrepared) {
    await attempt('Removing load fixtures', cleanupFixtures);
  }
  await attempt('Removing load queue jobs', () => backgroundQueue.obliterate({ force: true }));
  await attempt('Closing load queue', () => backgroundQueue.close());
  await attempt('Closing load Redis connection', () => redisConnection.quit());
  await attempt('Closing PostgreSQL pool', () => pool.end());
  return errors;
}

try {
  await runSimulation();
} catch (error) {
  simulationError = error;
}

if (simulationError && fixtureDatabasePrepared && loadCustomerId && !latestMetrics) {
  try {
    latestMetrics = await collectMetrics(
      loadCustomerId,
      (Date.now() - startedAt) / 1000,
      observedCapacityViolationRiders,
    );
    console.log(JSON.stringify({ run_id: runId, ...latestMetrics }, null, 2));
  } catch (error) {
    console.error('Dispatch load simulator could not collect partial metrics:', error);
  }
}

const cleanupErrors = await cleanup();
if (simulationError) {
  console.error('Dispatch load simulation failed:', simulationError);
  process.exitCode = 1;
}
if (cleanupErrors.length > 0) {
  console.error('Dispatch load simulator cleanup failed:', new AggregateError(cleanupErrors));
  process.exitCode = 1;
}
