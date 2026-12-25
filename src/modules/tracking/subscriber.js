import { redisConnection } from '../../infrastructure/redis.js';
import { createTrackingHub } from './hub.js';

export const trackingHub = createTrackingHub(() => redisConnection.duplicate());
