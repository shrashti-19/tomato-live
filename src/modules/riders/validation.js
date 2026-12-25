import { AppError } from '../../shared/app-error.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxGeoLatitude = 85.05112878;

function validateUuid(value, label) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', `${label} must be a UUID`);
  }

  return value.toLowerCase();
}

export function validateRiderId(value) {
  return validateUuid(value, 'Rider ID');
}

export function validateOfferId(value) {
  return validateUuid(value, 'Offer ID');
}

function validateCoordinates(latitude, longitude) {
  if (
    typeof latitude !== 'number'
    || !Number.isFinite(latitude)
    || latitude < -maxGeoLatitude
    || latitude > maxGeoLatitude
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Latitude must be between ${-maxGeoLatitude} and ${maxGeoLatitude}`,
    );
  }

  if (
    typeof longitude !== 'number'
    || !Number.isFinite(longitude)
    || longitude < -180
    || longitude > 180
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Longitude must be between -180 and 180');
  }

  return { latitude, longitude };
}

export function validateLocation(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A JSON object is required');
  }

  return validateCoordinates(body.latitude, body.longitude);
}

export function validateNearbySearch(latitude, longitude, radiusMeters) {
  const coordinates = validateCoordinates(latitude, longitude);
  if (
    typeof radiusMeters !== 'number'
    || !Number.isFinite(radiusMeters)
    || radiusMeters <= 0
    || radiusMeters > 100000
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Search radius must be greater than 0 and no more than 100000 meters');
  }

  return { ...coordinates, radiusMeters };
}
