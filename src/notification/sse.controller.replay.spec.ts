import { fakeMulti } from '@/shared/testing/redis-multi';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from '@/prisma/prisma.service';
import { AuthSessionGuard } from '@/shared/guards/auth.guard';
import { TtsBatchStatus } from '@/voice/queue/tts-batch-job.interface';
import { TTS_BATCH_REDIS_PREFIX } from '@/voice/queue/tts-batch-queue.constants';
import { TtsBatchQueueService } from '@/voice/queue/tts-batch-queue.service';
import { TtsBatchReplaySource } from '@/voice/queue/tts-batch-replay.source';
import { VoiceModule } from '@/voice/voice.module';
import { JobEventsService } from './services/job-events.service';
import { SseController } from './sse.controller';

const BATCH = 'batch-1';

describe('SseController replaying a TTS batch to a late subscriber', () => {
  let app: INestApplication<App>;
  const hashes = new Map<string, Record<string, string>>();
  const hgetall = (key: string) =>
    Promise.resolve({ ...(hashes.get(key) ?? {}) });
  const smembers = () => Promise.resolve(['_placeholder', '1']);
  const redis = {
    hgetall,
    hget: (key: string, field: string) =>
      Promise.resolve(hashes.get(key)?.[field] ?? null),
    smembers,
    multi: fakeMulti({ hgetall, smembers }),
    quit: () => Promise.resolve('OK'),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SseController],
      providers: [
        JobEventsService,
        TtsBatchReplaySource,
        {
          provide: TtsBatchQueueService,
          useFactory: () =>
            new TtsBatchQueueService(
              { add: jest.fn() } as never,
              redis as never,
            ),
        },
        {
          provide: PrismaService,
          useValue: { session: { count: () => Promise.resolve(1) } },
        },
      ],
    })
      .overrideGuard(AuthSessionGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          ctx.switchToHttp().getRequest().authUserData = {
            userId: 'user-1',
            authSessionId: 'session-1',
          };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(() => app.close());

  const readStream = () =>
    request(app.getHttpServer())
      .get(`/events/jobs/${BATCH}`)
      .timeout(2_000)
      .buffer(true)
      .parse((response, done) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => done(null, body));
      });

  it('sends the paragraphs finished before it connected, then the terminal event, and closes', async () => {
    hashes.set(`${TTS_BATCH_REDIS_PREFIX}:${BATCH}:meta`, {
      status: TtsBatchStatus.COMPLETED,
      totalQueued: '3',
      userId: 'user-1',
      storyId: 'story-1',
      error: '1/3 paragraphs failed',
      finalized: '1',
      finalizedStatus: TtsBatchStatus.COMPLETED,
    });
    hashes.set(`${TTS_BATCH_REDIS_PREFIX}:${BATCH}:completed`, {
      _placeholder: '',
      '2': 'https://audio/2',
      '0': 'https://audio/0',
    });

    const res = await readStream();

    expect(res.status).toBe(200);
    const events = (res.body as string)
      .split('\n\n')
      .filter((block) => block.includes('data:'))
      .map((block) => {
        const name = /^event: (.+)$/m.exec(block)?.[1];
        const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? '{}') as {
          type: string;
          jobId: string;
          jobType: string;
          progress: number;
          result?: Record<string, unknown>;
        };
        return {
          name,
          type: data.type,
          jobId: data.jobId,
          jobType: data.jobType,
          progress: data.progress,
          result: data.result,
        };
      });
    expect(events).toEqual([
      {
        name: 'progress',
        type: 'progress',
        jobId: BATCH,
        jobType: 'voice',
        progress: 99,
        result: { paragraphIndex: 0, audioUrl: 'https://audio/0' },
      },
      {
        name: 'progress',
        type: 'progress',
        jobId: BATCH,
        jobType: 'voice',
        progress: 99,
        result: { paragraphIndex: 2, audioUrl: 'https://audio/2' },
      },
      {
        name: 'completed',
        type: 'completed',
        jobId: BATCH,
        jobType: 'voice',
        progress: 100,
        result: {
          totalParagraphs: 3,
          completedParagraphs: 2,
          failedParagraphs: 1,
        },
      },
    ]);
  });

  it('is wired into the voice module so production subscribers get the replay', () => {
    const providers = Reflect.getMetadata(
      'providers',
      VoiceModule,
    ) as unknown[];

    expect(providers).toContain(TtsBatchReplaySource);
  });
});
