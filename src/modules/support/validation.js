import { AppError } from '../../shared/app-error.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateSupportQuestion(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A JSON object is required');
  }

  if (typeof body.order_id !== 'string' || !uuidPattern.test(body.order_id)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid order_id is required');
  }

  if (
    typeof body.question !== 'string'
    || body.question.trim().length === 0
    || body.question.trim().length > 1000
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Question must contain between 1 and 1000 characters',
    );
  }

  return {
    orderId: body.order_id.toLowerCase(),
    question: body.question.trim(),
  };
}
