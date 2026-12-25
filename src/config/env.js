import 'dotenv/config';

function required(name) {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function optional(name) {
  return process.env[name]?.trim() || '';
}

const port = Number(process.env.PORT ?? 3000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

const jwtSecret = required('JWT_SECRET');
if (Buffer.byteLength(jwtSecret, 'utf8') < 32) {
  throw new Error('JWT_SECRET must be at least 32 bytes');
}

const webhookReplayWindowSeconds = Number(
  process.env.WEBHOOK_REPLAY_WINDOW_SECONDS ?? 300,
);
if (
  !Number.isInteger(webhookReplayWindowSeconds)
  || webhookReplayWindowSeconds < 1
  || webhookReplayWindowSeconds > 86400
) {
  throw new Error('WEBHOOK_REPLAY_WINDOW_SECONDS must be an integer from 1 to 86400');
}

const riderSearchRadiusMeters = Number(
  process.env.RIDER_SEARCH_RADIUS_METERS ?? 5000,
);
if (
  !Number.isInteger(riderSearchRadiusMeters)
  || riderSearchRadiusMeters < 1
  || riderSearchRadiusMeters > 100000
) {
  throw new Error('RIDER_SEARCH_RADIUS_METERS must be an integer from 1 to 100000');
}

const dispatchOfferTtlSeconds = Number(
  process.env.DISPATCH_OFFER_TTL_SECONDS ?? 30,
);
if (
  !Number.isInteger(dispatchOfferTtlSeconds)
  || dispatchOfferTtlSeconds < 1
  || dispatchOfferTtlSeconds > 1800
) {
  throw new Error('DISPATCH_OFFER_TTL_SECONDS must be an integer from 1 to 1800');
}

const averageTravelSpeedKmh = Number(
  process.env.AVERAGE_TRAVEL_SPEED_KMH ?? 20,
);
if (
  !Number.isFinite(averageTravelSpeedKmh)
  || averageTravelSpeedKmh < 1
  || averageTravelSpeedKmh > 100
) {
  throw new Error('AVERAGE_TRAVEL_SPEED_KMH must be a number from 1 to 100');
}

const aiProviderUrl = optional('AI_PROVIDER_URL');
const aiModel = optional('AI_MODEL');
if (Boolean(aiProviderUrl) !== Boolean(aiModel)) {
  throw new Error('AI_PROVIDER_URL and AI_MODEL must be configured together');
}
if (aiProviderUrl) {
  let parsedProviderUrl;
  try {
    parsedProviderUrl = new URL(aiProviderUrl);
  } catch {
    throw new Error('AI_PROVIDER_URL must be a valid HTTP or HTTPS URL');
  }
  if (!['http:', 'https:'].includes(parsedProviderUrl.protocol)) {
    throw new Error('AI_PROVIDER_URL must be a valid HTTP or HTTPS URL');
  }
}

const aiTimeoutMs = Number(process.env.AI_TIMEOUT_MS ?? 5000);
if (!Number.isInteger(aiTimeoutMs) || aiTimeoutMs < 100 || aiTimeoutMs > 30000) {
  throw new Error('AI_TIMEOUT_MS must be an integer from 100 to 30000');
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port,
  databaseUrl: required('DATABASE_URL'),
  redisUrl: required('REDIS_URL'),
  queueName: process.env.QUEUE_NAME?.trim() || 'tomato-live-jobs',
  jwtSecret,
  paymentWebhookSecret: required('PAYMENT_WEBHOOK_SECRET'),
  evalActorsEnabled: process.env.EVAL_ACTORS_ENABLED?.trim() === 'true',
  webhookReplayWindowSeconds,
  riderSearchRadiusMeters,
  dispatchOfferTtlSeconds,
  averageTravelSpeedKmh,
  aiProviderUrl,
  aiModel,
  aiApiKey: optional('AI_API_KEY'),
  aiTimeoutMs,
};
