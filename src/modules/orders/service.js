import { createHash } from 'node:crypto';
import { pool } from '../../db/pool.js';
import { AppError } from '../../shared/app-error.js';
import {
  centsToDecimal,
  decimalToNumber,
  MAX_MONEY_CENTS,
  moneyToCents,
} from './money.js';
import { validateOrderInput, validateStatusUpdate } from './validation.js';
import { createPendingPayment } from '../payments/mock-provider.js';
import {
  createDispatchTask,
  publishPendingDispatchTasks,
} from '../dispatch/outbox.js';
import { publishOrderStatus } from '../tracking/events.js';

const legalTransitions = {
  PLACED: ['ACCEPTED'],
  ACCEPTED: ['READY'],
  READY: ['PICKED_UP'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
const cancellableStatuses = ['PLACED', 'ACCEPTED', 'READY'];

function orderSummary(order) {
  return {
    id: order.id,
    status: order.status,
    total: decimalToNumber(order.total),
  };
}

function createRequestHash(input) {
  const canonicalItems = [...input.items]
    .sort((left, right) => left.menuItemId.localeCompare(right.menuItemId));
  const canonicalRequest = JSON.stringify({
    restaurantId: input.restaurantId,
    items: canonicalItems,
  });

  return createHash('sha256').update(canonicalRequest).digest('hex');
}

async function findOrder(client, orderId) {
  const orderResult = await client.query(
    `SELECT id, customer_id, restaurant_id, status, total, created_at, updated_at
     FROM orders
     WHERE id = $1`,
    [orderId],
  );
  const order = orderResult.rows[0];

  if (!order) {
    return null;
  }

  const itemResult = await client.query(
    `SELECT id, menu_item_id, item_name, unit_price, quantity, line_total
     FROM order_items
     WHERE order_id = $1
     ORDER BY line_number`,
    [orderId],
  );

  return {
    ...orderSummary(order),
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    created_at: order.created_at,
    updated_at: order.updated_at,
    items: itemResult.rows.map((item) => ({
      id: item.id,
      menu_item_id: item.menu_item_id,
      name: item.item_name,
      unit_price: decimalToNumber(item.unit_price),
      quantity: item.quantity,
      line_total: decimalToNumber(item.line_total),
    })),
  };
}

async function existingIdempotentOrder(client, customerId, key, requestHash, expectedTotalCents) {
  const result = await client.query(
    `SELECT id, request_hash, total
     FROM orders
     WHERE customer_id = $1 AND idempotency_key = $2
     FOR UPDATE`,
    [customerId, key],
  );
  const order = result.rows[0];

  if (!order) {
    return null;
  }

  if (order.request_hash !== requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different order',
    );
  }

  if (
    expectedTotalCents !== null
    && moneyToCents(order.total) !== expectedTotalCents
  ) {
    throw new AppError(400, 'TOTAL_MISMATCH', 'Provided total does not match the current order total');
  }

  return findOrder(client, order.id);
}

export async function createOrder(customer, idempotencyKey, body) {
  const input = validateOrderInput(body);
  const requestHash = createRequestHash(input);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const customerResult = await client.query(
      `SELECT id
       FROM users
       WHERE id = $1 AND role = 'customer'
       FOR SHARE`,
      [customer.id],
    );
    if (customerResult.rowCount === 0) {
      throw new AppError(403, 'FORBIDDEN', 'A valid customer account is required to place an order');
    }

    const existing = await existingIdempotentOrder(
      client,
      customer.id,
      idempotencyKey,
      requestHash,
      input.expectedTotalCents,
    );
    if (existing) {
      await client.query('COMMIT');
      return orderSummary(existing);
    }

    const restaurantResult = await client.query(
      `SELECT r.id
       FROM restaurants r
       JOIN users u ON u.id = r.id
       WHERE r.id = $1 AND r.is_active = TRUE AND u.role = 'restaurant'
       FOR SHARE OF r, u`,
      [input.restaurantId],
    );
    if (restaurantResult.rowCount === 0) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant was not found or is inactive');
    }

    const menuItemIds = input.items.map((item) => item.menuItemId);
    const menuResult = await client.query(
      `SELECT id, name, price
       FROM menu_items
       WHERE restaurant_id = $1
         AND is_active = TRUE
         AND id = ANY($2::uuid[])
       FOR SHARE`,
      [input.restaurantId, menuItemIds],
    );
    const menuItems = new Map(menuResult.rows.map((item) => [item.id, item]));

    if (menuItems.size !== input.items.length) {
      throw new AppError(400, 'INVALID_MENU_ITEMS', 'One or more menu items are missing or unavailable');
    }

    let totalCents = 0;
    const orderItems = input.items.map((requestedItem) => {
      const menuItem = menuItems.get(requestedItem.menuItemId);
      const unitPriceCents = moneyToCents(menuItem.price, 'Menu item price');
      const lineTotalCents = unitPriceCents * requestedItem.quantity;
      if (lineTotalCents > MAX_MONEY_CENTS) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Order item total is outside the supported amount range');
      }
      totalCents += lineTotalCents;

      return {
        ...requestedItem,
        name: menuItem.name,
        unitPriceCents,
        lineTotalCents,
      };
    });

    if (
      !Number.isSafeInteger(totalCents)
      || totalCents <= 0
      || totalCents > MAX_MONEY_CENTS
    ) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Order total is outside the supported amount range');
    }
    if (input.expectedTotalCents !== null && input.expectedTotalCents !== totalCents) {
      throw new AppError(400, 'TOTAL_MISMATCH', 'Provided total does not match the current menu prices');
    }

    const orderResult = await client.query(
      `INSERT INTO orders (
         customer_id, restaurant_id, idempotency_key, request_hash, status, total
       )
       VALUES ($1, $2, $3, $4, 'PLACED', $5)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING id, status, total`,
      [
        customer.id,
        input.restaurantId,
        idempotencyKey,
        requestHash,
        centsToDecimal(totalCents),
      ],
    );

    if (orderResult.rowCount === 0) {
      const duplicate = await existingIdempotentOrder(
        client,
        customer.id,
        idempotencyKey,
        requestHash,
        input.expectedTotalCents,
      );
      if (duplicate) {
        await client.query('COMMIT');
        return orderSummary(duplicate);
      }
      throw new Error('Idempotency conflict occurred but the original order was not found');
    }

    const order = orderResult.rows[0];
    const valueGroups = [];
    const values = [];
    for (const [index, item] of orderItems.entries()) {
      const offset = index * 7;
      valueGroups.push(
        `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7})`,
      );
      values.push(
        order.id,
        item.menuItemId,
        index,
        item.name,
        centsToDecimal(item.unitPriceCents),
        item.quantity,
        centsToDecimal(item.lineTotalCents),
      );
    }
    await client.query(
      `INSERT INTO order_items (
         order_id, menu_item_id, line_number, item_name, unit_price, quantity, line_total
       )
       VALUES ${valueGroups.join(', ')}`,
      values,
    );

    await client.query(
      `INSERT INTO order_events (order_id, actor_id, from_status, to_status)
       VALUES ($1, $2, NULL, 'PLACED')`,
      [order.id, customer.id],
    );
    await createPendingPayment(client, order.id, order.total);

    await client.query('COMMIT');
    return orderSummary(order);
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Order transaction rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function getOrder(orderId, actor) {
  const order = await findOrder(pool, orderId);
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  }

  const isOwner = actor.role === 'customer' && actor.id === order.customer_id;
  const isRestaurant = actor.role === 'restaurant' && actor.id === order.restaurant_id;
  if (actor.role !== 'admin' && !isOwner && !isRestaurant) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to view this order');
  }

  return order;
}

function authorizeTransition(order, actor, nextStatus) {
  if (actor.role === 'admin') {
    return;
  }

  if (actor.role === 'customer' && actor.id === order.customer_id) {
    if (nextStatus === 'CANCELLED') {
      if (order.status === 'PLACED') {
        return;
      }
      throw new AppError(409, 'CANCELLATION_NOT_ALLOWED', 'Customers can cancel only while an order is PLACED');
    }

    throw new AppError(403, 'FORBIDDEN', 'Customers cannot advance order status');
  }

  if (actor.role === 'restaurant' && actor.id === order.restaurant_id) {
    if (nextStatus === 'CANCELLED') {
      if (cancellableStatuses.includes(order.status)) {
        return;
      }
      throw new AppError(409, 'CANCELLATION_NOT_ALLOWED', 'This order can no longer be cancelled');
    }
    if (['ACCEPTED', 'READY'].includes(nextStatus)) {
      return;
    }
  }

  throw new AppError(403, 'FORBIDDEN', 'You do not have permission to change this order');
}

export async function updateOrderStatus(orderId, actor, body) {
  const { status, reason } = validateStatusUpdate(body);
  const client = await pool.connect();
  let updatedOrder;

  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, customer_id, restaurant_id, status, total
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );
    const order = result.rows[0];

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found');
    }

    authorizeTransition(order, actor, status);

    if (status === 'CANCELLED') {
      if (!cancellableStatuses.includes(order.status)) {
        throw new AppError(409, 'CANCELLATION_NOT_ALLOWED', 'This order can no longer be cancelled');
      }
    } else if (!legalTransitions[order.status].includes(status)) {
      throw new AppError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Cannot move an order from ${order.status} to ${status}`,
      );
    }

    if (status === 'ACCEPTED') {
      const paymentResult = await client.query(
        `SELECT status, amount
         FROM payments
         WHERE order_id = $1
         FOR UPDATE`,
        [orderId],
      );
      const payment = paymentResult.rows[0];
      if (!payment || payment.status !== 'SUCCEEDED') {
        throw new AppError(409, 'PAYMENT_REQUIRED', 'Order can be accepted only after successful payment');
      }
      if (moneyToCents(payment.amount, 'Payment amount') !== moneyToCents(order.total, 'Order total')) {
        throw new AppError(409, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match the order total');
      }
    }

    const updated = await client.query(
      `UPDATE orders
       SET status = $2,
           dispatch_status = CASE WHEN $2 = 'READY' THEN 'SEARCHING' ELSE dispatch_status END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, status, total, updated_at`,
      [orderId, status],
    );
    await client.query(
      `INSERT INTO order_events (order_id, actor_id, from_status, to_status, reason)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderId, actor.id, order.status, status, reason],
    );

    if (status === 'READY') {
      await createDispatchTask(client, orderId, 'DISPATCH_ORDER');
    }

    await client.query('COMMIT');
    updatedOrder = updated.rows[0];
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Order status transaction rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }

  await publishOrderStatus(orderId, updatedOrder.status, updatedOrder.updated_at);
  if (status === 'READY') {
    await publishPendingDispatchTasks();
  }
  return orderSummary(updatedOrder);
}
