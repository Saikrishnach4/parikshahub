import { Redis } from 'ioredis';
import { config } from './config';

export function createRedis(): Redis {
  return new Redis(config.redisUrl(), { maxRetriesPerRequest: 3, lazyConnect: false });
}
