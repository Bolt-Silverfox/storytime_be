import { fakeMulti } from '@/shared/testing/redis-multi';
import { JobEventType } from '@/notification/services/job-events.service';
import { TtsBatchStatus } from './tts-batch-job.interface';
import { TTS_BATCH_REDIS_PREFIX } from './tts-batch-queue.constants';
import { TtsBatchQueueService } from './tts-batch-queue.service';
import {
  MAX_PENDING_SNAPSHOTS,
  TtsBatchReplaySource,
} from './tts-batch-replay.source';

const BATCH = 'batch-1';
const OWNER = 'user-1';

const fakeRedis = () => {
  const hashes = new Map<string, Record<string, string>>();
  const sets = new Map<string, Set<string>>();
  const hgetall = (key: string) =>
    Promise.resolve({ ...(hashes.get(key) ?? {}) });
  const smembers = (key: string) => Promise.resolve([...(sets.get(key) ?? [])]);
  const redis = {
    hashes,
    sets,
    hgetall,
    hget: (key: string, field: string) =>
      Promise.resolve(hashes.get(key)?.[field] ?? null),
    smembers,
    multi: fakeMulti({
      hgetall: (key: string): Promise<unknown> => redis.hgetall(key),
      smembers: (key: string): Promise<unknown> => redis.smembers(key),
    }),
  };
  return redis;
};

describe('TtsBatchReplaySource', () => {
  let redis: ReturnType<typeof fakeRedis>;
  let source: TtsBatchReplaySource;
  const registerReplaySource = jest.fn();

  const seed = (opts: {
    meta: Record<string, string>;
    completed?: Record<number, string>;
    failed?: number[];
  }) => {
    redis.hashes.set(`${TTS_BATCH_REDIS_PREFIX}:${BATCH}:meta`, opts.meta);
    redis.hashes.set(`${TTS_BATCH_REDIS_PREFIX}:${BATCH}:completed`, {
      _placeholder: '',
      ...opts.completed,
    });
    redis.sets.set(
      `${TTS_BATCH_REDIS_PREFIX}:${BATCH}:failed`,
      new Set(['_placeholder', ...(opts.failed ?? []).map(String)]),
    );
  };

  const meta = (
    status: TtsBatchStatus,
    extra: Record<string, string> = {},
  ) => ({
    status,
    totalQueued: '4',
    userId: OWNER,
    storyId: 'story-1',
    ...extra,
  });

  beforeEach(() => {
    redis = fakeRedis();
    const queueService = new TtsBatchQueueService(
      { add: jest.fn() } as never,
      redis as never,
    );
    source = new TtsBatchReplaySource(
      { registerReplaySource } as never,
      queueService,
    );
  });

  it('registers itself with the job event stream on module init', () => {
    source.onModuleInit();

    expect(registerReplaySource).toHaveBeenCalledWith(source);
  });

  it('returns nothing for an unknown or expired batch', async () => {
    await expect(source.snapshot(BATCH, OWNER)).resolves.toBeNull();
  });

  it("returns nothing for another user's batch", async () => {
    seed({
      meta: meta(TtsBatchStatus.PROCESSING),
      completed: { 0: 'https://audio/0' },
    });

    await expect(source.snapshot(BATCH, 'intruder')).resolves.toBeNull();
  });

  it('replays every completed paragraph of a running batch in index order, without a terminal event', async () => {
    seed({
      meta: meta(TtsBatchStatus.PROCESSING),
      completed: { 2: 'https://audio/2', 0: 'https://audio/0' },
      failed: [1],
    });

    const events = await source.snapshot(BATCH, OWNER);

    expect(events).toEqual([
      expect.objectContaining({
        type: JobEventType.PROGRESS,
        jobId: BATCH,
        userId: OWNER,
        jobType: 'voice',
        progress: 75,
        result: { paragraphIndex: 0, audioUrl: 'https://audio/0' },
      }),
      expect.objectContaining({
        type: JobEventType.PROGRESS,
        progress: 75,
        result: { paragraphIndex: 2, audioUrl: 'https://audio/2' },
      }),
    ]);
  });

  it('withholds the terminal event while a self-heal retry is still pending', async () => {
    seed({
      meta: meta(TtsBatchStatus.COMPLETED, { error: '1/4 paragraphs failed' }),
      completed: { 0: 'https://audio/0' },
      failed: [1],
    });

    const events = await source.snapshot(BATCH, OWNER);

    expect(events?.map((e) => e.type)).toEqual([JobEventType.PROGRESS]);
  });

  it('replays only paragraphs, with no terminal event, for a batch an older worker finished', async () => {
    seed({
      meta: meta(TtsBatchStatus.COMPLETED, { error: '' }),
      completed: { 0: 'https://audio/0', 1: 'https://audio/1' },
    });

    const events = await source.snapshot(BATCH, OWNER);

    expect(events?.map((e) => e.type)).toEqual([
      JobEventType.PROGRESS,
      JobEventType.PROGRESS,
    ]);
  });

  it('ends a finalized batch with the completed tally, counting failed paragraphs', async () => {
    seed({
      meta: meta(TtsBatchStatus.COMPLETED, {
        error: '1/4 paragraphs failed',
        finalized: '1',
        finalizedStatus: TtsBatchStatus.COMPLETED,
      }),
      completed: {
        0: 'https://audio/0',
        2: 'https://audio/2',
        3: 'https://audio/3',
      },
      failed: [1],
    });

    const events = await source.snapshot(BATCH, OWNER);

    expect(events?.map((e) => e.type)).toEqual([
      JobEventType.PROGRESS,
      JobEventType.PROGRESS,
      JobEventType.PROGRESS,
      JobEventType.COMPLETED,
    ]);
    expect(events?.[3]).toEqual(
      expect.objectContaining({
        jobId: BATCH,
        userId: OWNER,
        jobType: 'voice',
        progress: 100,
        result: {
          totalParagraphs: 4,
          completedParagraphs: 3,
          failedParagraphs: 1,
        },
      }),
    );
  });

  it('ends a finalized failed batch with a failed event carrying the stored error', async () => {
    seed({
      meta: meta(TtsBatchStatus.FAILED, {
        error: '4/4 paragraphs failed',
        finalized: '1',
        finalizedStatus: TtsBatchStatus.FAILED,
      }),
      failed: [0, 1, 2, 3],
    });

    const events = await source.snapshot(BATCH, OWNER);

    expect(events).toEqual([
      expect.objectContaining({
        type: JobEventType.FAILED,
        jobId: BATCH,
        userId: OWNER,
        jobType: 'voice',
        error: '4/4 paragraphs failed',
      }),
    ]);
  });

  it('returns nothing for a batch with no recorded owner', async () => {
    seed({
      meta: { status: TtsBatchStatus.PROCESSING, totalQueued: '4' },
      completed: { 0: 'https://audio/0' },
    });

    await expect(source.snapshot(BATCH, OWNER)).resolves.toBeNull();
  });

  it('measures replay progress against every position in the story, like the live stream', async () => {
    seed({
      meta: meta(TtsBatchStatus.PROCESSING, { totalParagraphs: '8' }),
      completed: { 0: 'https://audio/0', 2: 'https://audio/2' },
      failed: [1],
    });

    const events = await source.snapshot(BATCH, OWNER);

    expect(events?.[0].progress).toBe(38);
  });

  it('counts a position once when it shows up as both completed and failed', async () => {
    seed({
      meta: meta(TtsBatchStatus.PROCESSING, { totalParagraphs: '4' }),
      completed: { 0: 'https://audio/0', 1: 'https://audio/1' },
      failed: [1],
    });

    const events = await source.snapshot(BATCH, OWNER);

    expect(events?.map((e) => e.progress)).toEqual([50, 50]);
  });

  it('skips replay instead of queueing more reads while too many snapshots are pending', async () => {
    seed({
      meta: meta(TtsBatchStatus.PROCESSING),
      completed: { 0: 'https://audio/0' },
    });
    const stalled = new Promise<Record<string, string>>(() => {});
    const realHgetall = redis.hgetall;
    redis.hgetall = () => stalled;
    for (let i = 0; i < MAX_PENDING_SNAPSHOTS; i++) {
      void source.snapshot(BATCH, OWNER);
    }
    const reads = jest.fn(realHgetall);
    redis.hgetall = reads;

    await expect(source.snapshot(BATCH, OWNER)).resolves.toBeNull();
    expect(reads).not.toHaveBeenCalled();
  });
});
