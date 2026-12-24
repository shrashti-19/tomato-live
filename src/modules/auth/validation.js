import { AppError } from '../../shared/app-error.js';
import { REGISTRABLE_ROLES } from './roles.js';

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function requireBodyObject(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A JSON object is required');
  }
}

function normalizeEmail(email) {
  if (typeof email !== 'string') {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email is required');
  }

  const normalized = email.trim().toLowerCase();
  if (normalized.length > 254 || !emailPattern.test(normalized)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email is required');
  }

  return normalized;
}

function validatePassword(password) {
  if (
    typeof password !== 'string'
    || password.trim().length === 0
    || password.length < 8
    || Buffer.byteLength(password, 'utf8') > 72
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Password must be 8 or more characters and no more than 72 bytes',
    );
  }

  return password;
}

export function validateRegistration(body) {
  requireBodyObject(body);

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length === 0 || name.length > 120) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Name must be between 1 and 120 characters');
  }

  const role = body.role ?? 'customer';
  if (!REGISTRABLE_ROLES.includes(role)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Role must be customer, restaurant, or rider',
    );
  }

  return {
    name,
    email: normalizeEmail(body.email),
    password: validatePassword(body.password),
    role,
  };
}

export function validateLogin(body) {
  requireBodyObject(body);

  return {
    email: normalizeEmail(body.email),
    password: validatePassword(body.password),
  };
}
