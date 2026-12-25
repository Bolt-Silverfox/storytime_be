import { fakeMulti } from '@/shared/testing/redis-multi';
import { TtsBatchRedisModel } from '@/shared/testing/tts-batch-redis-model';
import { TtsBatchStatus } from './tts-batch-job.interface';
import {
  TTS_BATCH_REDIS_PREFIX,
  TTS_BATCH_REDIS_TTL,
} from './tts-batch-queue.constants';
import { TtsBatchQueueService } from './tts-batch-queue.service';

const BATCH = 'batch-1';
const META = `${TTS_BATCH_REDIS_PREFIX}:${BATCH}:meta`;
const COMPLETED = `${TTS_BATCH_REDIS_PREFIX}:${BATCH}:completed`;
const FAILED = `${TTS_BATCH_REDIS_PREFIX}:${BATCH}:failed`;

const memoryRedis = () => {
  const model = new TtsBatchRedisModel();
  const { hashes, sets } = model;
  let failNextWrite = false;
  const refuse = () => {
    failNextWrite = false;
    return new Error('OOM command not allowed');
  };
  const concurrentWrites = new Map<string, () => Promise<void>>();
  const afterReading = async (keys: string[]) => {
    for (const key of keys) {
      const write = concurrentWrites.get(key);
      concurrentWrites.delete(key);
      if (write) await write();
    }
  };
  const hset = (key: string, fields: Record<string, string>) => {
    hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
  };
  const redis = {
    hashes,
    sets,
    ttls: model.ttls,
    whenRead: (key: string, write: () => Promise<void>) => {
      concurrentWrites.set(key, write);
    },
    failNextWrite: () => {
      failNextWrite = true;
    },
    eval: jest.fn((script: string, numKeys: number, ...args: string[]) =>
      failNextWrite
        ? Promise.reject(refuse())
        : Promise.resolve(
            model.run(script, args.slice(0, numKeys), args.slice(numKeys)),
          ),
    ),
    hgetall: jest.fn(async (key: string) => {
      const read = { ...(hashes.get(key) ?? {}) };
      await afterReading([key]);
      return read;
    }),
    hget: jest.fn((key: string, field: string) =>
      Promise.resolve(hashes.get(key)?.[field] ?? null),
    ),
    smembers: jest.fn(async (key: string) => {
      const read = [...(sets.get(key) ?? [])];
      await afterReading([key]);
      return read;
    }),
    exists: jest.fn((key: string) =>
      Promise.resolve(hashes.has(key) || sets.has(key) ? 1 : 0),
    ),
    del: jest.fn(() => Promise.resolve(1)),
    multi: fakeMulti(
      {
        hgetall: (key) => Promise.resolve({ ...(hashes.get(key) ?? {}) }),
        smembers: (key) => Promise.resolve([...(sets.get(key) ?? [])]),
      },
      afterReading,
    ),
    pipeline: () => {
      const ops: Array<() => [Error | null, unknown]> = [];
      const p = {
        hset: (key: string, a: Record<string, string> | string, b?: string) => {
          ops.push(() => {
            if (failNextWrite) return [refuse(), null];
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
        srem: (key: string, member: string) => {
          ops.push(() => {
            sets.get(key)?.delete(member);
            return [null, 1];
          });
          return p;
        },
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
  let queue: { add: jest.Mock; getJob: jest.Mock };
  let service: TtsBatchQueueService;

  const seedMeta = (meta: Record<string, string>) => {
    redis.hashes.set(META, meta);
    redis.hashes.set(COMPLETED, { _placeholder: '', 0: 'https://audio/0' });
  };

  beforeEach(() => {
    redis = memoryRedis();
    queue = {
      add: jest.fn().mockResolvedValue(undefined),
      getJob: jest.fn().mockResolvedValue(undefined),
    };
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

      await service.updateBatchMeta(BATCH, 0, { finalized: false });

      expect(redis.hashes.get(META)?.finalized).toBe('0');
    });

    it('does not recreate the metadata of a batch whose tracking keys expired', async () => {
      const written = await service.updateBatchMeta(BATCH, 0, {
        status: TtsBatchStatus.COMPLETED,
        finalized: true,
      });

      expect(written).toBe('missing');
      expect(redis.hashes.has(META)).toBe(false);
    });

    it('rejects when Redis refuses the metadata write', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'u' });
      redis.failNextWrite();

      await expect(
        service.updateBatchMeta(BATCH, 0, {
          status: TtsBatchStatus.COMPLETED,
          finalized: true,
        }),
      ).rejects.toThrow('OOM command not allowed');
    });
  });

  describe('generation fencing', () => {
    it('keeps the paragraphs alive as long as the finalized metadata', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'u' });
      redis.sets.set(FAILED, new Set(['_placeholder', '1']));
      redis.ttls.set(COMPLETED, 40);
      redis.ttls.set(FAILED, 40);

      await service.updateBatchMeta(BATCH, 1, {
        status: TtsBatchStatus.COMPLETED,
        finalized: true,
      });

      expect(redis.ttls.get(META)).toBe(TTS_BATCH_REDIS_TTL);
      expect(redis.ttls.get(COMPLETED)).toBe(TTS_BATCH_REDIS_TTL);
      expect(redis.ttls.get(FAILED)).toBe(TTS_BATCH_REDIS_TTL);
    });

    it("keeps a newer generation's finalized state when a stalled older generation writes late", async () => {
      seedMeta({
        status: TtsBatchStatus.COMPLETED,
        userId: 'u',
        finalized: '1',
        writtenGeneration: '1',
      });

      const written = await service.updateBatchMeta(BATCH, 0, {
        status: TtsBatchStatus.COMPLETED,
        error: '1/3 paragraphs failed',
        finalized: false,
      });

      expect(written).toBe('stale');
      expect(redis.hashes.get(META)).toEqual(
        expect.objectContaining({ finalized: '1', writtenGeneration: '1' }),
      );
      expect(redis.hashes.get(META)?.error).toBeUndefined();
    });

    it("lets the newest generation replace an older generation's state", async () => {
      seedMeta({
        status: TtsBatchStatus.FAILED,
        userId: 'u',
        finalized: '0',
        writtenGeneration: '0',
      });

      const written = await service.updateBatchMeta(BATCH, 1, {
        status: TtsBatchStatus.COMPLETED,
        finalized: true,
      });

      expect(written).toBe('written');
      expect(redis.hashes.get(META)).toEqual(
        expect.objectContaining({
          status: TtsBatchStatus.COMPLETED,
          finalized: '1',
          writtenGeneration: '1',
        }),
      );
    });

    it('does not mark a paragraph failed after another generation completed it', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'u' });
      redis.sets.set(FAILED, new Set(['_placeholder']));

      await service.markParagraphFailed(BATCH, 0);

      expect([...(redis.sets.get(FAILED) ?? [])]).toEqual(['_placeholder']);
    });

    it('marks a paragraph failed while no generation has completed it', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'u' });
      redis.sets.set(FAILED, new Set(['_placeholder']));

      await service.markParagraphFailed(BATCH, 1);

      expect(redis.sets.get(FAILED)?.has('1')).toBe(true);
    });

    it('rejects when Redis refuses a completed-paragraph write', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'u' });
      redis.failNextWrite();

      await expect(
        service.markParagraphCompleted(BATCH, 1, 'https://audio/1'),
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
      redis.whenRead(META, () => {
        redis.hashes.set(META, {
          ...redis.hashes.get(META),
          status: TtsBatchStatus.COMPLETED,
          finalized: '1',
          finalizedStatus: TtsBatchStatus.COMPLETED,
        });
        return Promise.resolve();
      });

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot).toEqual(
        expect.objectContaining({
          status: expect.objectContaining({ status: TtsBatchStatus.FAILED }),
          finalized: false,
        }),
      );
    });

    it('does not trust a finalized flag whose status an older worker overwrote afterwards', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'user-1' });
      await service.updateBatchMeta(BATCH, 0, {
        status: TtsBatchStatus.COMPLETED,
        error: '',
        finalized: true,
      });
      redis.hashes.set(META, {
        ...redis.hashes.get(META),
        status: TtsBatchStatus.FAILED,
        error: 'out of attempts',
      });

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot?.finalized).toBe(false);
    });

    it('trusts the finalized flag the current worker sealed', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'user-1' });
      await service.updateBatchMeta(BATCH, 0, {
        status: TtsBatchStatus.COMPLETED,
        error: '',
        finalized: true,
      });

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot?.finalized).toBe(true);
    });

    it('does not report a batch as finalized once its paragraph data has expired', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'user-1' });
      await service.updateBatchMeta(BATCH, 0, {
        status: TtsBatchStatus.COMPLETED,
        error: '',
        finalized: true,
      });
      redis.hashes.delete(COMPLETED);
      redis.sets.delete(FAILED);

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot?.finalized).toBe(false);
    });

    it('treats a record written by a worker that predates finalization as unfinished', async () => {
      seedMeta({
        status: TtsBatchStatus.COMPLETED,
        totalQueued: '2',
        userId: 'user-1',
        storyId: 'story-1',
        error: '',
      });

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      expect(snapshot).toEqual(
        expect.objectContaining({ finalized: false, totalPositions: 2 }),
      );
    });

    it('sees every processed position when a retry heals one while the snapshot is read', async () => {
      seedMeta({
        status: TtsBatchStatus.COMPLETED,
        totalQueued: '6',
        totalParagraphs: '6',
        userId: 'user-1',
      });
      redis.hashes.set(COMPLETED, {
        _placeholder: '',
        ...Object.fromEntries(
          [0, 1, 2, 3].map((i) => [i, `https://audio/${i}`]),
        ),
      });
      redis.sets.set(FAILED, new Set(['_placeholder', '4', '5']));
      redis.whenRead(COMPLETED, () =>
        service.markParagraphCompleted(BATCH, 4, 'https://audio/4'),
      );

      const snapshot = await service.getBatchSnapshot(BATCH, 'user-1');

      const positions = new Set([
        ...snapshot!.status.completedParagraphs.map((p) => p.index),
        ...snapshot!.status.failedParagraphs,
      ]);
      expect(redis.hashes.get(COMPLETED)?.[4]).toBe('https://audio/4');
      expect(redis.sets.get(FAILED)?.has('4')).toBe(false);
      expect([...positions].sort()).toEqual([0, 1, 2, 3, 4, 5]);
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

    it('finds a queued self-heal retry even when its marker was never stored', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'user-1' });
      queue.getJob.mockImplementation((id: string) =>
        Promise.resolve(id === `${BATCH}-retry-1` ? { id } : undefined),
      );

      await expect(service.hasPendingRetry(BATCH, 0)).resolves.toBe(true);
      await expect(service.hasPendingRetry(BATCH, 1)).resolves.toBe(false);
    });

    it('reports no pending retry for a batch that never scheduled one', async () => {
      seedMeta({ status: TtsBatchStatus.PROCESSING, userId: 'user-1' });

      await expect(service.hasPendingRetry(BATCH, 0)).resolves.toBe(false);
    });
  });
});
