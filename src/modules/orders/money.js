import { AppError } from '../../shared/app-error.js';

const moneyPattern = /^(0|[1-9]\d{0,9})(?:\.(\d{1,2}))?$/;
export const MAX_MONEY_CENTS = 999_999_999_999;

export function moneyToCents(value, field = 'total') {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string'
      ? value.trim()
      : '';
  const match = moneyPattern.exec(text);

  if (!match) {
    throw new AppError(400, 'VALIDATION_ERROR', `${field} must be a non-negative amount with at most 2 decimal places`);
  }

  const fraction = (match[2] ?? '').padEnd(2, '0');
  const cents = Number(match[1]) * 100 + Number(fraction);

  if (!Number.isSafeInteger(cents) || cents > MAX_MONEY_CENTS) {
    throw new AppError(400, 'VALIDATION_ERROR', `${field} is outside the supported amount range`);
  }

  return cents;
}

export function centsToDecimal(cents) {
  const whole = Math.floor(cents / 100);
  const fraction = String(cents % 100).padStart(2, '0');
  return `${whole}.${fraction}`;
}

export function decimalToNumber(value) {
  return Number(value);
}
