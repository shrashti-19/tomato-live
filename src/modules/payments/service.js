import { pool } from '../../db/pool.js';
import { AppError } from '../../shared/app-error.js';
import { moneyToCents } from '../orders/money.js';
import { validateOrderId } from '../orders/validation.js';
import { verifyWebhookSignature } from './signature.js';

function parseWebhookEvent(rawBody) {
  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_WEBHOOK_BODY', 'Webhook body must contain valid JSON');
  }

  if (
    event === null
    || typeof event !== 'object'
    || Array.isArray(event)
    || typeof event.id !== 'string'
    || event.id.trim().length === 0
    || event.id.length > 200
    || /[\u0000-\u001f\u007f]/.test(event.id)
  ) {
    throw new AppError(400, 'INVALID_WEBHOOK_BODY', 'Webhook event ID is invalid');
  }
  if (!['payment.succeeded', 'payment.failed'].includes(event.type)) {
    throw new AppError(400, 'UNSUPPORTED_WEBHOOK_EVENT', 'Webhook event type is not supported');
  }
  if (
    event.data === null
    || typeof event.data !== 'object'
    || Array.isArray(event.data)
  ) {
    throw new AppError(400, 'INVALID_WEBHOOK_BODY', 'Webhook data must be an object');
  }

  const orderId = validateOrderId(event.data.order_id);
  const amountCents = moneyToCents(event.data.amount, 'Payment amount');

  return {
    eventId: event.id,
    eventType: event.type,
    orderId,
    amountCents,
  };
}

export async function processPaymentWebhook(signatureHeader, rawBody) {
  verifyWebhookSignature(signatureHeader, rawBody);
  const event = parseWebhookEvent(rawBody);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const existingEvent = await client.query(
      'SELECT 1 FROM webhook_events WHERE event_id = $1',
      [event.eventId],
    );
    if (existingEvent.rowCount > 0) {
      throw new AppError(409, 'DUPLICATE_WEBHOOK_EVENT', 'Webhook event has already been processed');
    }

    const result = await client.query(
      `SELECT o.id, o.status AS order_status, o.total,
              p.id AS payment_id, p.amount, p.status AS payment_status
       FROM orders o
       JOIN payments p ON p.order_id = o.id
       WHERE o.id = $1
       FOR UPDATE OF o, p`,
      [event.orderId],
    );
    const payment = result.rows[0];
    if (!payment) {
      throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment or order was not found');
    }

    const claimedEvent = await client.query(
      `INSERT INTO webhook_events (event_id, event_type, order_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [event.eventId, event.eventType, event.orderId],
    );
    if (claimedEvent.rowCount === 0) {
      throw new AppError(409, 'DUPLICATE_WEBHOOK_EVENT', 'Webhook event has already been processed');
    }

    const amountCents = moneyToCents(payment.amount, 'Payment amount');
    const orderTotalCents = moneyToCents(payment.total, 'Order total');
    if (
      event.amountCents !== amountCents
      || event.amountCents !== orderTotalCents
    ) {
      throw new AppError(400, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match the order total');
    }
    if (payment.order_status !== 'PLACED') {
      throw new AppError(409, 'ORDER_NOT_PAYABLE', 'Only PLACED orders can receive payment events');
    }
    if (payment.payment_status !== 'PENDING') {
      throw new AppError(409, 'PAYMENT_NOT_PENDING', 'Payment is not pending');
    }

    const nextPaymentStatus = event.eventType === 'payment.succeeded'
      ? 'SUCCEEDED'
      : 'FAILED';
    await client.query(
      `UPDATE payments
       SET status = $2, updated_at = NOW()
       WHERE id = $1`,
      [payment.payment_id, nextPaymentStatus],
    );
    await client.query(
      'UPDATE orders SET updated_at = NOW() WHERE id = $1',
      [payment.id],
    );

    await client.query('COMMIT');
    return {
      event_id: event.eventId,
      order_id: event.orderId,
      payment_status: nextPaymentStatus,
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Payment transaction rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}
