import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import express from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { pool } from '../src/db/pool.js';
import { env } from '../src/config/env.js';
import { runMigrations } from '../src/db/run-migrations.js';
import { authenticate } from '../src/middleware/authenticate.js';
import { authorizeRoles } from '../src/middleware/authorize-roles.js';
import authRouter from '../src/modules/auth/routes.js';
import { errorHandler } from '../src/shared/error-handler.js';

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const databaseTestOptions = {
  skip: hasTestDatabase ? false : 'Set TEST_DATABASE_URL to run database integration tests',
};
const testApp = express();
testApp.use(express.json());
testApp.use('/api/auth', authRouter);
testApp.get(
  '/admin-check',
  authenticate,
  authorizeRoles('admin'),
  (_request, response) => response.json({ access: 'admin' }),
);
testApp.use(errorHandler);

function testEmail() {
  return `phase2-test-${randomUUID()}@example.com`;
}

async function registerTestUser(email, role = 'customer') {
  return request(testApp)
    .post('/api/auth/register')
    .send({ name: 'Test User', email, password: 'a-safe-test-password', role });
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
        'DELETE FROM users WHERE email LIKE $1',
        ['phase2-test-%@example.com'],
      );
    }
  } finally {
    await pool.end();
  }
});

test('registration validates the request body', async () => {
  const response = await request(testApp)
    .post('/api/auth/register')
    .send({ name: '', email: 'not-an-email', password: 'short' });

  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'VALIDATION_ERROR');
});

test('registration does not allow self-assigned admin roles', async () => {
  const response = await registerTestUser(testEmail(), 'admin');

  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'VALIDATION_ERROR');
});

test('registration stores a bcrypt hash and returns no password hash', databaseTestOptions, async () => {
  const email = testEmail();
  const response = await registerTestUser(email);

  assert.equal(response.status, 201);
  assert.equal(response.body.user.email, email);
  assert.equal(response.body.user.role, 'customer');
  assert.equal(Object.hasOwn(response.body.user, 'password_hash'), false);

  const stored = await pool.query(
    'SELECT password_hash FROM users WHERE email = $1',
    [email],
  );
  assert.notEqual(stored.rows[0].password_hash, 'a-safe-test-password');
  assert.equal(await bcrypt.compare('a-safe-test-password', stored.rows[0].password_hash), true);
});

test('rider registration creates an available profile with default capacity', databaseTestOptions, async () => {
  const email = testEmail();
  const response = await registerTestUser(email, 'rider');

  assert.equal(response.status, 201);
  const profile = await pool.query(
    `SELECT r.capacity, r.availability_status
     FROM riders r
     JOIN users u ON u.id = r.user_id
     WHERE u.email = $1`,
    [email],
  );
  assert.deepEqual(profile.rows[0], {
    capacity: 2,
    availability_status: 'AVAILABLE',
  });
});

test('login returns a signed JWT for valid credentials', databaseTestOptions, async () => {
  const email = testEmail();
  await registerTestUser(email);

  const response = await request(testApp)
    .post('/api/auth/login')
    .send({ email, password: 'a-safe-test-password' });

  assert.equal(response.status, 200);
  assert.equal(response.body.user.email, email);
  assert.equal(response.body.user.role, 'customer');

  const payload = jwt.verify(response.body.token, env.jwtSecret, { algorithms: ['HS256'] });
  assert.equal(payload.sub, response.body.user.id);
  assert.equal(payload.role, 'customer');
});

test('login rejects both unknown users and incorrect passwords', databaseTestOptions, async () => {
  const email = testEmail();
  await registerTestUser(email);

  const incorrectPassword = await request(testApp)
    .post('/api/auth/login')
    .send({ email, password: 'wrong-password' });
  const unknownEmail = await request(testApp)
    .post('/api/auth/login')
    .send({ email: testEmail(), password: 'a-safe-test-password' });

  assert.equal(incorrectPassword.status, 401);
  assert.equal(unknownEmail.status, 401);
  assert.equal(incorrectPassword.body.error.code, 'INVALID_CREDENTIALS');
  assert.equal(unknownEmail.body.error.code, 'INVALID_CREDENTIALS');
});

test('registration rejects duplicate emails without regard to case', databaseTestOptions, async () => {
  const email = testEmail();
  const first = await registerTestUser(email);
  const duplicate = await registerTestUser(email.toUpperCase());

  assert.equal(first.status, 201);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, 'EMAIL_ALREADY_REGISTERED');
});

test('role middleware allows admins and rejects other or missing credentials', async () => {
  const adminToken = jwt.sign(
    { role: 'admin' },
    env.jwtSecret,
    { algorithm: 'HS256', subject: randomUUID(), expiresIn: '1h' },
  );
  const customerToken = jwt.sign(
    { role: 'customer' },
    env.jwtSecret,
    { algorithm: 'HS256', subject: randomUUID(), expiresIn: '1h' },
  );

  const allowed = await request(testApp)
    .get('/admin-check')
    .set('Authorization', `Bearer ${adminToken}`);
  const forbidden = await request(testApp)
    .get('/admin-check')
    .set('Authorization', `Bearer ${customerToken}`);
  const unauthenticated = await request(testApp).get('/admin-check');

  assert.equal(allowed.status, 200);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.error.code, 'AUTHENTICATION_REQUIRED');
});
