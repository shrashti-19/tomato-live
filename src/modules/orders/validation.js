import { AppError } from '../../shared/app-error.js';
import { moneyToCents } from './money.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validStatuses = ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

function requireObject(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A JSON object is required');
  }
}

export function validateIdempotencyKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';

  if (key.length === 0 || key.length > 128 || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A valid Idempotency-Key header is required');
  }

  return key;
}

export function validateOrderId(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Order ID must be a UUID');
  }

  return value;
}

export function validateOrderInput(body) {
  requireObject(body);

  if (typeof body.restaurant_id !== 'string' || !uuidPattern.test(body.restaurant_id)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid restaurant_id is required');
  }

  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Order must contain between 1 and 50 items');
  }

  const seenMenuItems = new Set();
  const items = body.items.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Each item must be an object');
    }

    if (typeof item.menu_item_id !== 'string' || !uuidPattern.test(item.menu_item_id)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Each item needs a valid menu_item_id');
    }

    const menuItemId = item.menu_item_id.toLowerCase();
    if (seenMenuItems.has(menuItemId)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Duplicate menu items must be combined');
    }
    seenMenuItems.add(menuItemId);

    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Each item quantity must be an integer from 1 to 99');
    }

    return { menuItemId, quantity: item.quantity };
  });

  const expectedTotalCents = Object.hasOwn(body, 'total')
    ? moneyToCents(body.total)
    : null;

  return {
    restaurantId: body.restaurant_id.toLowerCase(),
    items,
    expectedTotalCents,
  };
}

export function validateStatusUpdate(body) {
  requireObject(body);

  if (typeof body.status !== 'string' || !validStatuses.includes(body.status)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid next order status is required');
  }

  const reason = typeof body.reason === 'string' ? body.reason.trim() : null;
  if (body.status === 'CANCELLED' && (!reason || reason.length > 500)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Cancellation reason must be between 1 and 500 characters');
  }
  if (reason && reason.length > 500) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Reason must be no more than 500 characters');
  }

  return { status: body.status, reason };
}
