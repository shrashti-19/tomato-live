import { Queue } from 'bullmq';
import { env } from '../config/env.js';
import { redisConnection } from './redis.js';

export const backgroundQueue = new Queue(env.queueName, {
  connection: redisConnection,
});

let connectionErrorLogged = false;

backgroundQueue.on('error', (error) => {
  if (!connectionErrorLogged) {
    console.error(`BullMQ queue connection error (${error.code ?? error.name})`);
    connectionErrorLogged = true;
  }
});

backgroundQueue.on('ready', () => {
  connectionErrorLogged = false;
});
