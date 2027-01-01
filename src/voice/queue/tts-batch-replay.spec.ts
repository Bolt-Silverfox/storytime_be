import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  JobEventsService,
  JobEventType,
} from '@/notification/services/job-events.service';
import { SseController } from '@/notification/sse.controller';
import { PrismaService } from '@/prisma/prisma.service';
import {
  AuthSessionGuard,
  AuthenticatedRequest,
} from '@/shared/guards/auth.guard';
import { fakeMulti } from '@/shared/testing/redis-multi';
import { VoiceModule } from '../voice.module';
import { TtsBatchStatus } from './tts-batch-job.interface';
import { TtsBatchQueueService } from './tts-batch-queue.service';
import { TtsBatchReplaySource } from './tts-batch-replay.source';

const BATCH = 'batch-1';
const OWNER = 'user-1';
const INTRUDER = 'user-2';

describe('TTS batch replay', () => {
  let app: INestApplication<App>;
  let source: TtsBatchReplaySource;
  let jobEvents: JobEventsService;
  const hashes = new Map<string, Record<string, string>>();
  const sets = new Map<string, string[]>();

  const seed = (
    meta: Record<string, string>,
    completed: Record<string, string> = {},
    failed: number[] = [],
  ) => {
    hashes.set(`tts-batch:${BATCH}:meta`, {
      totalQueued: '3',
      ...(meta.finalized === '1' ? { finalizedStatus: meta.status } : {}),
      ...meta,
    });
    hashes.set(`tts-batch:${BATCH}:completed`, {
      _placeholder: '',
      ...completed,
    });
    sets.set(`tts-batch:${BATCH}:failed`, [
      '_placeholder',
      ...failed.map(String),
    ]);
  };

  beforeAll(async () => {
    const redis = {
      multi: fakeMulti({
        hgetall: (key) => Promise.resolve(hashes.get(key) ?? {}),
        smembers: (key) => Promise.resolve(sets.get(key) ?? []),
      }),
      quit: () => Promise.resolve('OK'),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [SseController],
      providers: [
        JobEventsService,
        TtsBatchReplaySource,
        {
          provide: TtsBatchQueueService,
          useValue: new TtsBatchQueueService({} as never, redis as never),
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
          switchToHttp: () => { getRequest: () => AuthenticatedRequest };
        }) => {
          const req = ctx.switchToHttp().getRequest();
          req.authUserData = {
            userId: req.headers['x-test-user'],
            authSessionId: 'session-1',
          } as AuthenticatedRequest['authUserData'];
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    source = moduleRef.get(TtsBatchReplaySource);
    jobEvents = moduleRef.get(JobEventsService);
  });

  beforeEach(() => {
    hashes.clear();
    sets.clear();
  });

  afterAll(() => app.close());

  const readStream = async (userId: string) => {
    const res = await request(app.getHttpServer())
      .get(`/events/jobs/${BATCH}`)
      .set('x-test-user', userId)
      .timeout(2_000)
      .buffer(true)
      .parse((response, done) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => done(null, body));
      });
    return (res.body as string)
      .split('\n\n')
      .filter((block) => block.includes('data:'))
      .map((block) => {
        const { timestamp, ...data } = JSON.parse(
          /^data: (.+)$/m.exec(block)?.[1] ?? '{}',
        ) as Record<string, unknown>;
        expect(typeof timestamp).toBe('string');
        return { event: /^event: (.+)$/m.exec(block)?.[1], ...data };
      });
  };

  const types = async (userId = OWNER) =>
    (await source.snapshot(BATCH, userId)).map((event) => event.type);

  it('sends a late subscriber the finished paragraphs, then the terminal event, and closes', async () => {
    seed(
      { status: TtsBatchStatus.COMPLETED, userId: OWNER, finalized: '1' },
      { '2': 'https://audio/2', '0': 'https://audio/0' },
      [1],
    );
    const voice = { jobId: BATCH, jobType: 'voice' };

    await expect(readStream(OWNER)).resolves.toEqual([
      {
        ...voice,
        event: 'progress',
        type: 'progress',
        progress: 99,
        result: { paragraphIndex: 0, audioUrl: 'https://audio/0' },
      },
      {
        ...voice,
        event: 'progress',
        type: 'progress',
        progress: 99,
        result: { paragraphIndex: 2, audioUrl: 'https://audio/2' },
      },
      {
        ...voice,
        event: 'completed',
        type: 'completed',
        progress: 100,
        result: {
          totalParagraphs: 3,
          completedParagraphs: 2,
          failedParagraphs: 1,
        },
      },
    ]);
  });

  it.each([
    ['owned by someone else', { userId: OWNER }],
    ['owned by a guest session', { userId: 'guest-1', isGuest: '1' }],
    ['with no recorded owner', {}],
  ])(
    'sends an intruder nothing from a batch %s',
    async (_label, owner: Record<string, string>) => {
      seed(
        { status: TtsBatchStatus.COMPLETED, finalized: '1', ...owner },
        { '0': 'https://audio/private' },
      );
      const stream = readStream(INTRUDER);
      setTimeout(
        () => jobEvents.emitFailed(BATCH, INTRUDER, 'story', 'end of test'),
        100,
      );

      expect(await stream).toEqual([
        expect.objectContaining({ type: 'failed', error: 'end of test' }),
      ]);
    },
  );

  it('replays paragraphs only while the batch is not finalized', async () => {
    seed(
      { status: TtsBatchStatus.COMPLETED, userId: OWNER, finalized: '0' },
      { '0': 'https://audio/0' },
      [1],
    );

    await expect(types()).resolves.toEqual([JobEventType.PROGRESS]);
  });

  it('replays paragraphs only for a batch written before the finalized flag existed', async () => {
    seed(
      { status: TtsBatchStatus.COMPLETED, userId: OWNER },
      { '0': 'https://audio/0' },
    );

    await expect(types()).resolves.toEqual([JobEventType.PROGRESS]);
  });

  it('replays the failure of a finalized batch in which every paragraph failed', async () => {
    seed(
      {
        status: TtsBatchStatus.FAILED,
        userId: OWNER,
        finalized: '1',
        error: '3/3 paragraphs failed',
      },
      {},
      [0, 1, 2],
    );

    await expect(source.snapshot(BATCH, OWNER)).resolves.toEqual([
      expect.objectContaining({
        type: JobEventType.FAILED,
        jobType: 'voice',
        error: '3/3 paragraphs failed',
      }),
    ]);
  });

  it('does not announce completion when the stored paragraphs have expired', async () => {
    hashes.set(`tts-batch:${BATCH}:meta`, {
      status: TtsBatchStatus.COMPLETED,
      userId: OWNER,
      finalized: '1',
      finalizedStatus: TtsBatchStatus.COMPLETED,
      totalQueued: '3',
    });

    await expect(types()).resolves.toEqual([]);
  });

  it('replays nothing for an unknown job', async () => {
    await expect(types()).resolves.toEqual([]);
  });

  it('is provided by the voice module', () => {
    expect(Reflect.getMetadata('providers', VoiceModule)).toContain(
      TtsBatchReplaySource,
    );
  });
});
