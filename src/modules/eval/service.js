import { randomBytes, randomUUID } from 'node:crypto';
import { pool } from '../../db/pool.js';
import { createAccessToken, hashPassword } from '../auth/service.js';
import { updateRiderLocation } from '../riders/service.js';
import { removeRiderLocation } from '../riders/location-store.js';

const evaluationMenuItemName = 'Evaluation Meal';
const evaluationMenuItemPrice = 100;

function createActors(role, count) {
  return Array.from({ length: count }, () => ({
    id: randomUUID(),
    name: `Evaluation ${role}`,
    email: `eval-${role}-${randomUUID()}@example.invalid`,
    role,
  }));
}

function buildValues(rows, columns) {
  const parameters = [];
  const placeholders = rows.map((row) => {
    const rowPlaceholders = columns.map((column) => {
      parameters.push(row[column]);
      return `$${parameters.length}`;
    });
    return `(${rowPlaceholders.join(', ')})`;
  });

  return { placeholders: placeholders.join(', '), parameters };
}

async function insertRows(client, table, columns, rows) {
  if (rows.length === 0) {
    return;
  }

  const values = buildValues(rows, columns);
  await client.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${values.placeholders}`,
    values.parameters,
  );
}

async function insertActors(client, actors, input, passwordHash) {
  const allActors = [...actors.riders, ...actors.restaurants, ...actors.customers];
  const userRows = allActors.map((actor) => ({
    id: actor.id,
    name: actor.name,
    email: actor.email,
    password_hash: passwordHash,
    role: actor.role,
  }));
  const riderRows = actors.riders.map(({ id }) => ({
    user_id: id,
    capacity: input.riderCapacity,
    availability_status: 'AVAILABLE',
  }));
  const restaurantRows = actors.restaurants.map(({ id }) => ({
    id,
    latitude: input.latitude,
    longitude: input.longitude,
  }));
  const menuItemRows = actors.restaurants.map((restaurant) => ({
    id: restaurant.menuItemId,
    restaurant_id: restaurant.id,
    name: evaluationMenuItemName,
    price: evaluationMenuItemPrice,
    is_active: true,
  }));

  await insertRows(
    client,
    'users',
    ['id', 'name', 'email', 'password_hash', 'role'],
    userRows,
  );
  await insertRows(
    client,
    'riders',
    ['user_id', 'capacity', 'availability_status'],
    riderRows,
  );
  await insertRows(
    client,
    'restaurants',
    ['id', 'latitude', 'longitude'],
    restaurantRows,
  );
  await insertRows(
    client,
    'menu_items',
    ['id', 'restaurant_id', 'name', 'price', 'is_active'],
    menuItemRows,
  );
}

async function removeCreatedActors(actors) {
  const errors = [];
  const locationResults = await Promise.allSettled(
    actors.riders.map(({ id }) => removeRiderLocation(id)),
  );
  for (const result of locationResults) {
    if (result.status === 'rejected') {
      errors.push(result.reason);
    }
  }

  const ids = [
    ...actors.riders,
    ...actors.restaurants,
    ...actors.customers,
  ].map(({ id }) => id);
  if (ids.length > 0) {
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
      await client.query('COMMIT');
    } catch (error) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          errors.push(rollbackError);
        }
      }
      errors.push(error);
    } finally {
      client?.release();
    }
  }

  return errors;
}

export async function createEvaluationActors(input) {
  const actors = {
    riders: createActors('rider', input.riders),
    restaurants: createActors('restaurant', input.restaurants).map((restaurant) => ({
      ...restaurant,
      menuItemId: randomUUID(),
    })),
    customers: createActors('customer', input.customers),
  };
  const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await insertActors(client, actors, input, passwordHash);
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Evaluation actor transaction rollback failed:', rollbackError.message);
    }
    client.release();

    const cleanupErrors = await removeCreatedActors(actors);
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        'Evaluation actor creation failed and cleanup was incomplete',
      );
    }
    throw error;
  }
  client.release();

  try {
    for (const rider of actors.riders) {
      await updateRiderLocation(
        rider.id,
        { id: rider.id, role: 'rider' },
        { latitude: input.latitude, longitude: input.longitude },
      );
    }
  } catch (error) {
    const cleanupErrors = await removeCreatedActors(actors);
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        'Evaluation rider location setup failed and cleanup was incomplete',
      );
    }
    throw error;
  }

  return {
    riders: actors.riders.map(({ id }) => ({
      id,
      token: createAccessToken({ id, role: 'rider' }),
      capacity: input.riderCapacity,
    })),
    restaurants: actors.restaurants.map(({ id, menuItemId }) => ({
      id,
      token: createAccessToken({ id, role: 'restaurant' }),
      menu_items: [{
        id: menuItemId,
        name: evaluationMenuItemName,
        price: evaluationMenuItemPrice,
      }],
    })),
    customers: actors.customers.map(({ id }) => ({
      id,
      token: createAccessToken({ id, role: 'customer' }),
    })),
  };
}
