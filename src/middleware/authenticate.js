import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError } from '../shared/app-error.js';
import { USER_ROLES } from '../modules/auth/roles.js';

export function authenticate(request, _response, next) {
  const authorization = request.get('authorization') ?? '';
  const match = /^Bearer ([^\s]+)$/.exec(authorization);

  if (!match) {
    next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'A bearer token is required'));
    return;
  }

  let payload;
  try {
    payload = jwt.verify(match[1], env.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    next(new AppError(401, 'INVALID_TOKEN', 'The bearer token is invalid or expired'));
    return;
  }

  if (
    payload === null
    || typeof payload !== 'object'
    || typeof payload.sub !== 'string'
    || !USER_ROLES.includes(payload.role)
  ) {
    next(new AppError(401, 'INVALID_TOKEN', 'The bearer token is invalid or expired'));
    return;
  }

  request.user = { id: payload.sub, role: payload.role };
  next();
}
