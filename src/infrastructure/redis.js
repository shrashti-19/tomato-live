import Redis from 'ioredis';
import { env } from '../config/env.js';

export const redisConnection = new Redis(env.redisUrl, {
  maxRetriesPerRequest: null,
});

let connectionErrorLogged = false;

redisConnection.on('error', (error) => {
  if (!connectionErrorLogged) {
    console.error(`Redis connection error (${error.code ?? error.name})`);
    connectionErrorLogged = true;
  }
});

redisConnection.on('ready', () => {
  connectionErrorLogged = false;
});
