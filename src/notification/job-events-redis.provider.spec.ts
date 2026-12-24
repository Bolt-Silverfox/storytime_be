import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import {
  JobEventsBus,
  JobEventsBusProvider,
} from './job-events-redis.provider';
import { JobEventsService } from './services/job-events.service';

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
    jest.restoreAllMocks();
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

  it('closes sockets without a lingering disconnect timer', () => {
    const bus = make('redis://localhost:6379/3');

    expect(bus.publisher.options.disconnectTimeout).toBe(0);
    expect(bus.subscriber.options.disconnectTimeout).toBe(0);
  });

  it('falls back to the local Redis when REDIS_URL is unset', () => {
    const bus = make(undefined);

    expect(bus.publisher.options.host).toBe('localhost');
    expect(bus.publisher.options.port).toBe(6379);
  });

  it('shuts down promptly when Redis was never reachable', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const bus = make('redis://127.0.0.1:1/3');
    const service = new JobEventsService(bus);
    service.onModuleInit();
    service.emitProgress('story-job', 'user-1', 'story', 10);
    await new Promise((resolve) => setTimeout(resolve, 200));

    await service.onModuleDestroy();
    let retries = 0;
    bus.publisher.on('reconnecting', () => retries++);
    bus.subscriber.on('reconnecting', () => retries++);
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(retries).toBe(0);
  }, 2_000);
});
