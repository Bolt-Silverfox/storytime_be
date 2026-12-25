import { ConfigService } from '@nestjs/config';
import { scratchRedisEndpoint } from '@/shared/testing/scratch-redis';
import {
  JobEventsBus,
  JobEventsBusProvider,
} from '../job-events-redis.provider';
import { JobEventsService, SseMessageEvent } from './job-events.service';

const url = process.env.JOB_EVENTS_REDIS_SCRATCH_URL;
const d = url ? describe : describe.skip;

d('JobEventsService relay over a real Redis', () => {
  const services: JobEventsService[] = [];

  const start = () => {
    scratchRedisEndpoint(url as string);
    const config = { get: () => url } as unknown as ConfigService;
    const bus = (
      JobEventsBusProvider as { useFactory: (c: ConfigService) => JobEventsBus }
    ).useFactory(config);
    const service = new JobEventsService(bus);
    service.onModuleInit();
    services.push(service);
    return { service, bus };
  };

  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.onModuleDestroy()));
  });

  it('delivers an event from one instance to a stream on another exactly once', async () => {
    const a = start();
    const b = start();
    await new Promise<void>((resolve) => {
      const ready = () =>
        a.bus.publisher.status === 'ready' &&
        b.bus.subscriber.status === 'ready';
      const poll = () => (ready() ? resolve() : setTimeout(poll, 20));
      poll();
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const onB: SseMessageEvent[] = [];
    const onA: SseMessageEvent[] = [];
    b.service.subscribeToUserEvents('user-1').subscribe((e) => onB.push(e));
    a.service.subscribeToUserEvents('user-1').subscribe((e) => onA.push(e));
    a.service.emitProgress('story-job', 'user-1', 'story', 40);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(onB).toHaveLength(1);
    expect(onA).toHaveLength(1);
  });
});
