import { AppError } from '../../shared/app-error.js';
import { moneyToCents } from '../orders/money.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireObject(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A JSON object is required');
  }
}

export function validateRestaurantId(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Restaurant ID must be a UUID');
  }

  return value.toLowerCase();
}

function validateName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length === 0 || name.length > 120) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Item name must be between 1 and 120 characters');
  }

  return name;
}

function validatePrice(value) {
  const cents = moneyToCents(value, 'Item price');
  if (cents === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Item price must be greater than zero');
  }

  return cents / 100;
}

function validateActive(value) {
  if (typeof value !== 'boolean') {
    throw new AppError(400, 'VALIDATION_ERROR', 'is_active must be a boolean');
  }

  return value;
}

export function validateCreateMenuItem(body) {
  requireObject(body);
  return {
    name: validateName(body.name),
    price: validatePrice(body.price),
    isActive: Object.hasOwn(body, 'is_active') ? validateActive(body.is_active) : true,
  };
}

export function validateUpdateMenuItem(body) {
  requireObject(body);
  const input = {};

  if (Object.hasOwn(body, 'name')) {
    input.name = validateName(body.name);
  }
  if (Object.hasOwn(body, 'price')) {
    input.price = validatePrice(body.price);
  }
  if (Object.hasOwn(body, 'is_active')) {
    input.isActive = validateActive(body.is_active);
  }
  if (Object.keys(input).length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'At least one menu item field must be provided');
  }

  return input;
}

export function validateMenuItemId(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Menu item ID must be a UUID');
  }

  return value.toLowerCase();
}
