import { pool } from '../../db/pool.js';
import { AppError } from '../../shared/app-error.js';
import { decimalToNumber } from '../orders/money.js';
import {
  validateCreateMenuItem,
  validateRestaurantId,
  validateUpdateMenuItem,
  validateMenuItemId,
} from './validation.js';

function formatMenuItem(item) {
  return {
    id: item.id,
    restaurant_id: item.restaurant_id,
    name: item.name,
    price: decimalToNumber(item.price),
    is_active: item.is_active,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
}

async function authorizeRestaurant(restaurantId, actor) {
  const result = await pool.query(
    'SELECT id FROM restaurants WHERE id = $1',
    [restaurantId],
  );
  if (result.rowCount === 0) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant was not found');
  }
  if (actor.role !== 'admin' && actor.id !== restaurantId) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to manage this restaurant menu');
  }
}

export async function listMenuItems(restaurantIdValue, actor) {
  const restaurantId = validateRestaurantId(restaurantIdValue);
  await authorizeRestaurant(restaurantId, actor);
  const result = await pool.query(
    `SELECT id, restaurant_id, name, price, is_active, created_at, updated_at
     FROM menu_items
     WHERE restaurant_id = $1
     ORDER BY created_at, id`,
    [restaurantId],
  );

  return { items: result.rows.map(formatMenuItem) };
}

export async function createMenuItem(restaurantIdValue, actor, body) {
  const restaurantId = validateRestaurantId(restaurantIdValue);
  const input = validateCreateMenuItem(body);
  await authorizeRestaurant(restaurantId, actor);
  const result = await pool.query(
    `INSERT INTO menu_items (restaurant_id, name, price, is_active)
     VALUES ($1, $2, $3, $4)
     RETURNING id, restaurant_id, name, price, is_active, created_at, updated_at`,
    [restaurantId, input.name, input.price, input.isActive],
  );

  return formatMenuItem(result.rows[0]);
}

export async function updateMenuItem(restaurantIdValue, itemIdValue, actor, body) {
  const restaurantId = validateRestaurantId(restaurantIdValue);
  const itemId = validateMenuItemId(itemIdValue);
  const input = validateUpdateMenuItem(body);
  await authorizeRestaurant(restaurantId, actor);

  const columns = [];
  const values = [];
  if (Object.hasOwn(input, 'name')) {
    values.push(input.name);
    columns.push(`name = $${values.length}`);
  }
  if (Object.hasOwn(input, 'price')) {
    values.push(input.price);
    columns.push(`price = $${values.length}`);
  }
  if (Object.hasOwn(input, 'isActive')) {
    values.push(input.isActive);
    columns.push(`is_active = $${values.length}`);
  }
  values.push(itemId, restaurantId);
  const result = await pool.query(
    `UPDATE menu_items
     SET ${columns.join(', ')}, updated_at = NOW()
     WHERE id = $${values.length - 1} AND restaurant_id = $${values.length}
     RETURNING id, restaurant_id, name, price, is_active, created_at, updated_at`,
    values,
  );

  if (result.rowCount === 0) {
    throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item was not found');
  }

  return formatMenuItem(result.rows[0]);
}

export async function deactivateMenuItem(restaurantIdValue, itemIdValue, actor) {
  const restaurantId = validateRestaurantId(restaurantIdValue);
  const itemId = validateMenuItemId(itemIdValue);
  await authorizeRestaurant(restaurantId, actor);
  const result = await pool.query(
    `UPDATE menu_items
     SET is_active = FALSE, updated_at = NOW()
     WHERE id = $1 AND restaurant_id = $2
     RETURNING id, restaurant_id, name, price, is_active, created_at, updated_at`,
    [itemId, restaurantId],
  );

  if (result.rowCount === 0) {
    throw new AppError(404, 'MENU_ITEM_NOT_FOUND', 'Menu item was not found');
  }

  return formatMenuItem(result.rows[0]);
}
