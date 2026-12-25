import { redisConnection } from '../../infrastructure/redis.js';

export const RIDER_GEO_KEY = 'tomato-live:riders:locations';
export const RIDER_LOCATION_TTL_SECONDS = 60;

export function riderOnlineKey(riderId) {
  return `tomato-live:riders:online:${riderId}`;
}

function throwPipelineError(results) {
  const failure = results.find(([error]) => error);
  if (failure) {
    throw failure[0];
  }
}

export async function storeRiderLocation(riderId, longitude, latitude) {
  const results = await redisConnection
    .pipeline()
    .geoadd(RIDER_GEO_KEY, longitude, latitude, riderId)
    .set(riderOnlineKey(riderId), '1', 'EX', RIDER_LOCATION_TTL_SECONDS)
    .exec();
  throwPipelineError(results);
}

export async function findNearbyLocations(longitude, latitude, radiusMeters) {
  const results = await redisConnection.call(
    'GEOSEARCH',
    RIDER_GEO_KEY,
    'FROMLONLAT',
    longitude,
    latitude,
    'BYRADIUS',
    radiusMeters,
    'm',
    'WITHDIST',
    'ASC',
  );
  const locations = results.map((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) {
      throw new Error('Redis GEOSEARCH returned an invalid location result');
    }

    const distanceMeters = Number(entry[1]);
    if (!Number.isFinite(distanceMeters)) {
      throw new Error('Redis GEOSEARCH returned an invalid rider distance');
    }

    return { riderId: String(entry[0]), distanceMeters };
  });

  if (locations.length === 0) {
    return [];
  }

  const pipeline = redisConnection.pipeline();
  for (const location of locations) {
    pipeline.exists(riderOnlineKey(location.riderId));
  }
  const onlineResults = await pipeline.exec();
  throwPipelineError(onlineResults);

  const onlineLocations = [];
  const staleRiderIds = [];
  locations.forEach((location, index) => {
    if (Number(onlineResults[index][1]) === 1) {
      onlineLocations.push(location);
    } else {
      staleRiderIds.push(location.riderId);
    }
  });

  if (staleRiderIds.length > 0) {
    await redisConnection.zrem(RIDER_GEO_KEY, ...staleRiderIds);
  }

  return onlineLocations;
}

export async function getRiderLocation(riderId) {
  const result = await redisConnection.geopos(RIDER_GEO_KEY, riderId);
  const coordinates = result[0];
  if (!coordinates) {
    return null;
  }

  return {
    longitude: Number(coordinates[0]),
    latitude: Number(coordinates[1]),
  };
}

export async function removeRiderLocation(riderId) {
  const results = await redisConnection
    .pipeline()
    .zrem(RIDER_GEO_KEY, riderId)
    .del(riderOnlineKey(riderId))
    .exec();
  throwPipelineError(results);
}
