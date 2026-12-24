import { TtsBatchStatus } from './tts-batch-job.interface';
import { TTS_BATCH_REDIS_PREFIX } from './tts-batch-queue.constants';
import { TtsBatchQueueService } from './tts-batch-queue.service';

const BATCH = 'batch-1';
const META = `${TTS_BATCH_REDIS_PREFIX}:${BATCH}:meta`;
const COMPLETED = `${TTS_BATCH_REDIS_PREFIX}:${BATCH}:completed`;

const memoryRedis = () => {
  const hashes = new Map<string, Record<string, string>>();
  const sets = new Map<string, Set<string>>();
  let failNextHset = false;
  const hset = (key: string, fields: Record<string, string>) => {
    hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
  };
  const redis = {
    hashes,
    sets,
    failNextHset: () => {
      failNextHset = true;
    },
    hgetall: jest.fn((key: string) =>
      Promise.resolve({ ...(hashes.get(key) ?? {}) }),
    ),
    hget: jest.fn((key: string, field: string) =>
      Promise.resolve(hashes.get(key)?.[field] ?? null),
    ),
    smembers: jest.fn((key: string) =>
      Promise.resolve([...(sets.get(key) ?? [])]),
    ),
    exists: jest.fn((key: string) =>
      Promise.resolve(hashes.has(key) || sets.has(key) ? 1 : 0),
    ),
    del: jest.fn(() => Promise.resolve(1)),
    pipeline: () => {
      const ops: Array<() => [Error | null, unknown]> = [];
      const p = {
        hset: (key: string, a: Record<string, string> | string, b?: string) => {
          ops.push(() => {
            if (failNextHset) {
              failNextHset = false;
              return [new Error('OOM command not allowed'), null];
            }
            hset(key, typeof a === 'string' ? { [a]: b ?? '' } : a);
            return [null, 1];
          });
          return p;
        },
        sadd: (key: string, member: string) => {
          ops.push(() => {
            sets.set(key, new Set([...(sets.get(key) ?? []), member]));
            return [null, 1];
          });
          return p;
        },
        srem: () => p,
        expire: () => {
          ops.push(() => [null, 1]);
          return p;
        },
        exec: () => Promise.resolve(ops.map((op) => op())),
      };
      return p;
    },
  };
  return redis;
};

describe('TtsBatchQueueService batch state', () => {
  let redis: ReturnType<typeof memoryRedis>;
  let queue: { add: jest.Mock };
  let service: TtsBatchQueueService;

  const seedMeta = (meta: Record<string, string>) => {
    redis.hashes.set(META, meta);
    redis.hashes.set(COMPLETED, { _placeholder: '', 0: 'https://audio/0' });
  };

  beforeEach(() => {
    redis = memoryRedis();
    queue = { add: jest.fn().mockResolvedValue(undefined) };
    service = new TtsBatchQueueService(queue as never, redis as never);
  });

  describe('ownership', () => {
    const ownerless = {
      status: TtsBatchStatus.COMPLETED,
      totalQueued: '1',
      finalized: '1',
    };

    it('denies a user-scoped status read of a batch with no recorded owner', async () => {
      seedMeta(ownerless);

      await expect(service.getBatchStatus(BATCH, 'user-1')).resolves.toBeNull();
    });

    it('denies a shared-guest status read of a batch with no recorded owner', async () => {
      seedMeta({ ...ownerless, isGuest: '1' });

      await expect(
        service.getBatchStatus(BATCH, 'guest-1', { allowSharedGuest: true }),
      ).resolves.toBeNull();
    });

    it('denies a replay snapshot of a batch with no recorded owner', async () => {
      seedMeta(ownerless);

      await expect(
        service.getBatchSnapshot(BATCH, 'user-1'),
      ).resolves.toBeNull();
    });

    it('still lets the worker read an ownerless batch without a user scope', async () => {
      seedMeta(ownerless);

      await expect(service.getBatchStatus(BATCH)).resolves.toEqual(
        expect.objectContaining({ status: TtsBatchStatus.COMPLETED }),
      );
    });
  });

  describe('updateBatchMeta', () => {
    it('stores finalized false as 0, replacing an earlier 1', async () => {
      seedMeta({
        status: TtsBatchStatus.COMPLETED,
        userId: 'u',
        finalized: '1',
      });

      await service.updateBatchMeta(BATCH, { finalized: false });

      expect(redis.hashes.get(META)?.finalized).toBe('0');
    });

    it('does not recreate the metadata of a batch whose tracking keys expired', async () => {
      const written = await service.updateBatchMeta(BATCH, {
        status: TtsBatchStatus.COMPLETED,
        finalized: true,
      });

      expect(written).toBe(false);
      expect(redis.hashes.has(META)).toBe(false);
    });

    it('rejects when Redis refuses the metadata write inside the pipeline', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'u' });
      redis.failNextHset();

      await expect(
        service.updateBatchMeta(BATCH, {
          status: TtsBatchStatus.COMPLETED,
          finalized: true,
        }),
      ).rejects.toThrow('OOM command not allowed');
    });
  });

  describe('getBatchSnapshot', () => {
    it('takes status and finalized from the same metadata read', async () => {
      seedMeta({
        status: TtsBatchStatus.FAILED,
        totalQueued: '1',
        userId: 'user-1',
        finalized: '0',
      });
      redis.hgetall.mockImplementationOnce((key: string) => {
        const before = { ...(redis.hashes.get(key) ?? {}) };
        redis.hashes.set(META, {
          ...before,
          status: TtsBatchStatus.COMPLETED,
          finalized: '1',
        });
        return Promise.resolve(before);
      });

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot).toEqual(
        expect.objectContaining({
          status: expect.objectContaining({ status: TtsBatchStatus.FAILED }),
          finalized: false,
        }),
      );
    });

    it('reports the position total the batch was queued with', async () => {
      seedMeta({
        status: TtsBatchStatus.PROCESSING,
        totalQueued: '2',
        totalParagraphs: '5',
        userId: 'user-1',
      });

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot?.totalPositions).toBe(5);
    });

    it('falls back to the queued count for batches created before positions were stored', async () => {
      seedMeta({
        status: TtsBatchStatus.PROCESSING,
        totalQueued: '2',
        userId: 'user-1',
      });

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot?.totalPositions).toBe(2);
    });
  });

  describe('retry generations', () => {
    const job = {
      batchJobId: BATCH,
      storyId: 'story-1',
      voiceId: 'voice-1',
      userId: 'user-1',
      isPremium: false,
      provider: 'deepgram' as const,
      paragraphs: [{ index: 0, text: 'a', hash: 'h0' }],
      totalParagraphs: 3,
    };

    it('stores the position total when a batch is queued', async () => {
      const batchJobId = await service.queueBatch(job);

      expect(
        redis.hashes.get(`${TTS_BATCH_REDIS_PREFIX}:${batchJobId}:meta`)
          ?.totalParagraphs,
      ).toBe('3');
    });

    it('records a scheduled self-heal so the earlier generation knows it is not the last', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'user-1' });

      await service.queueRetryBatch(job, job.paragraphs, 1);

      await expect(service.hasPendingRetry(BATCH, 0)).resolves.toBe(true);
      await expect(service.hasPendingRetry(BATCH, 1)).resolves.toBe(false);
    });

    it('reports no pending retry for a batch that never scheduled one', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'user-1' });

      await expect(service.hasPendingRetry(BATCH, 0)).resolves.toBe(false);
    });
  });
});
