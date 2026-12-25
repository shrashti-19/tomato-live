import { AppError } from '../../shared/app-error.js';

const maxGeoLatitude = 85.05112878;
const maxRiders = 100;
const maxRestaurants = 50;
const maxCustomers = 350;
const maxActors = 500;
const maxRiderCapacity = 10;

function requireCount(value, name, maximum) {
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `${name} must be an integer from 0 to ${maximum}`,
    );
  }

  return value;
}

export function validateEvalActors(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A JSON object is required');
  }

  const riders = requireCount(body.riders, 'riders', maxRiders);
  const restaurants = requireCount(body.restaurants, 'restaurants', maxRestaurants);
  const customers = requireCount(body.customers, 'customers', maxCustomers);

  if (riders + restaurants + customers === 0 || riders + restaurants + customers > maxActors) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `The total number of actors must be from 1 to ${maxActors}`,
    );
  }

  if (
    !Number.isInteger(body.rider_capacity)
    || body.rider_capacity < 1
    || body.rider_capacity > maxRiderCapacity
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `rider_capacity must be an integer from 1 to ${maxRiderCapacity}`,
    );
  }

  const near = body.near;
  if (near === null || typeof near !== 'object' || Array.isArray(near)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'near must contain numeric lat and lng coordinates');
  }
  if (
    typeof near.lat !== 'number'
    || !Number.isFinite(near.lat)
    || near.lat < -maxGeoLatitude
    || near.lat > maxGeoLatitude
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `near.lat must be between ${-maxGeoLatitude} and ${maxGeoLatitude}`,
    );
  }
  if (
    typeof near.lng !== 'number'
    || !Number.isFinite(near.lng)
    || near.lng < -180
    || near.lng > 180
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'near.lng must be between -180 and 180');
  }

  return {
    riders,
    restaurants,
    customers,
    riderCapacity: body.rider_capacity,
    latitude: near.lat,
    longitude: near.lng,
  };
}
