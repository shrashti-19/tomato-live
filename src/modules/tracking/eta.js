import { env } from '../../config/env.js';

const earthRadiusMeters = 6371000;
const maxLatitude = 85.05112878;

function validCoordinates(latitude, longitude) {
  return Number.isFinite(latitude)
    && Number.isFinite(longitude)
    && latitude >= -maxLatitude
    && latitude <= maxLatitude
    && longitude >= -180
    && longitude <= 180;
}

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

export function calculateEta(orderId, riderLocation, restaurantLocation) {
  if (
    !riderLocation
    || !restaurantLocation
    || !validCoordinates(riderLocation.latitude, riderLocation.longitude)
    || !validCoordinates(restaurantLocation.latitude, restaurantLocation.longitude)
  ) {
    return null;
  }

  const latitudeDifference = toRadians(
    restaurantLocation.latitude - riderLocation.latitude,
  );
  const longitudeDifference = toRadians(
    restaurantLocation.longitude - riderLocation.longitude,
  );
  const riderLatitude = toRadians(riderLocation.latitude);
  const restaurantLatitude = toRadians(restaurantLocation.latitude);
  const haversine = Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(riderLatitude)
      * Math.cos(restaurantLatitude)
      * Math.sin(longitudeDifference / 2) ** 2;
  const distanceMeters = 2
    * earthRadiusMeters
    * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
  const speedMetersPerMinute = (env.averageTravelSpeedKmh * 1000) / 60;

  return {
    order_id: orderId,
    estimated_minutes: Math.ceil(distanceMeters / speedMetersPerMinute),
    distance_meters: Math.round(distanceMeters),
    average_speed_kmh: env.averageTravelSpeedKmh,
    destination: 'restaurant',
    method: 'straight_line_distance',
    is_estimate: true,
  };
}
