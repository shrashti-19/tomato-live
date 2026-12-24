import { AppError } from '../shared/app-error.js';
import { USER_ROLES } from '../modules/auth/roles.js';

export function authorizeRoles(...allowedRoles) {
  if (
    allowedRoles.length === 0
    || allowedRoles.some((role) => !USER_ROLES.includes(role))
  ) {
    throw new TypeError('authorizeRoles requires one or more valid user roles');
  }

  return (request, _response, next) => {
    if (!request.user) {
      next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
      return;
    }

    if (!allowedRoles.includes(request.user.role)) {
      next(new AppError(403, 'FORBIDDEN', 'You do not have permission to access this resource'));
      return;
    }

    next();
  };
}
