import { randomUUID } from 'node:crypto';
import { pool } from '../../src/db/pool.js';

export async function createRiderFixture(prefix = 'phase5-test') {
  const suffix = randomUUID();
  const riderResult = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Rider Test User', $1, 'test-only-hash', 'rider')
     RETURNING id`,
    [`${prefix}-${suffix}@example.com`],
  );
  const otherRiderResult = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Other Rider Test User', $1, 'test-only-hash', 'rider')
     RETURNING id`,
    [`${prefix}-${randomUUID()}@example.com`],
  );
  const adminResult = await pool.query(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Rider Test Admin', $1, 'test-only-hash', 'admin')
     RETURNING id`,
    [`${prefix}-${randomUUID()}@example.com`],
  );

  const rider = { id: riderResult.rows[0].id, role: 'rider' };
  const otherRider = { id: otherRiderResult.rows[0].id, role: 'rider' };
  const admin = { id: adminResult.rows[0].id, role: 'admin' };
  await pool.query(
    `INSERT INTO riders (user_id, capacity, availability_status)
     VALUES ($1, 2, 'AVAILABLE'), ($2, 1, 'AVAILABLE')`,
    [rider.id, otherRider.id],
  );

  return { rider, otherRider, admin };
}
