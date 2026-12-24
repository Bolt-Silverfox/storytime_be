import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import {
  JobEventsBus,
  JobEventsBusProvider,
} from './job-events-redis.provider';

const build = (redisUrl?: string): JobEventsBus => {
  const config = { get: () => redisUrl } as unknown as ConfigService;
  const factory = (
    JobEventsBusProvider as { useFactory: (c: ConfigService) => JobEventsBus }
  ).useFactory;
  return factory(config);
};

describe('JobEventsBusProvider', () => {
  const built: JobEventsBus[] = [];
  const make = (redisUrl?: string) => {
    const bus = build(redisUrl);
    built.push(bus);
    return bus;
  };

  afterEach(() => {
    for (const bus of built.splice(0)) {
      bus.publisher.disconnect();
      bus.subscriber.disconnect();
    }
  });

  it('scopes the channel to the logical database, since pub/sub ignores SELECT', () => {
    expect(make('redis://localhost:6379/3').channel).toBe('job-events:3');
    expect(make('redis://localhost:6379').channel).toBe('job-events:0');
  });

  it('uses two separate connections that do not connect until asked', () => {
    const bus = make('redis://localhost:6379/3');

    expect(bus.publisher).toBeInstanceOf(Redis);
    expect(bus.subscriber).toBeInstanceOf(Redis);
    expect(bus.subscriber).not.toBe(bus.publisher);
    expect(bus.publisher.status).toBe('wait');
    expect(bus.subscriber.status).toBe('wait');
  });

  it('never queues publishes while Redis is unreachable', () => {
    const bus = make('redis://localhost:6379/3');

    expect(bus.publisher.options.enableOfflineQueue).toBe(false);
  });

  it('falls back to the local Redis when REDIS_URL is unset', () => {
    const bus = make(undefined);

    expect(bus.publisher.options.host).toBe('localhost');
    expect(bus.publisher.options.port).toBe(6379);
  });
});
