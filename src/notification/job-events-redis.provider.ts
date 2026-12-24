import { Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const JOB_EVENTS_BUS = Symbol('JOB_EVENTS_BUS');

export interface JobEventsBus {
  channel: string;
  publisher: Redis;
  subscriber: Redis;
}

export const JobEventsBusProvider: Provider = {
  provide: JOB_EVENTS_BUS,
  inject: [ConfigService],
  useFactory: (config: ConfigService): JobEventsBus => {
    const redisUrl =
      config.get<string>('REDIS_URL') || 'redis://localhost:6379';
    const publisher = new Redis(redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      disconnectTimeout: 0,
    });
    const subscriber = new Redis(redisUrl, {
      lazyConnect: true,
      disconnectTimeout: 0,
    });
    return {
      channel: `job-events:${publisher.options.db ?? 0}`,
      publisher,
      subscriber,
    };
  },
};
