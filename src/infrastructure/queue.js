import { Queue } from 'bullmq';
import { env } from '../config/env.js';
import { redisConnection } from './redis.js';

export const backgroundQueue = new Queue(env.queueName, {
  connection: redisConnection,
});
