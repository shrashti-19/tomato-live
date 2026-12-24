import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/app-error.js';

const signaturePattern = /^t=(\d+),v1=([0-9a-f]{64})$/i;

export function verifyWebhookSignature(header, rawBody, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!Buffer.isBuffer(rawBody)) {
    throw new AppError(400, 'INVALID_WEBHOOK_BODY', 'Webhook body must be raw JSON bytes');
  }

  const match = typeof header === 'string' ? signaturePattern.exec(header) : null;
  if (!match) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'X-Signature header is missing or malformed');
  }

  const timestampText = match[1];
  const timestamp = Number(timestampText);
  if (
    !Number.isSafeInteger(timestamp)
    || timestamp <= 0
    || Math.abs(nowSeconds - timestamp) > env.webhookReplayWindowSeconds
  ) {
    throw new AppError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed replay window');
  }

  const expected = createHmac('sha256', env.paymentWebhookSecret)
    .update(`${timestampText}.`)
    .update(rawBody)
    .digest();
  const supplied = Buffer.from(match[2], 'hex');

  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is invalid');
  }

  return timestamp;
}
