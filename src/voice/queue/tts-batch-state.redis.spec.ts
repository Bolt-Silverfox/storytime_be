import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import {
  TtsBatchJobData,
  TtsBatchJobResult,
  TtsBatchStatus,
} from './tts-batch-job.interface';
import { TTS_BATCH_REDIS_TTL } from './tts-batch-queue.constants';
import { TtsBatchQueueService } from './tts-batch-queue.service';
import { TtsBatchProcessor } from './tts-batch.processor';

const describeRedis = process.env.REDIS_URL ? describe : describe.skip;

describeRedis('TTS batch state (real Redis)', () => {
  const OWNER = 'user-1';
  let redis: Redis;
  let queue: Queue<TtsBatchJobData>;
  let service: TtsBatchQueueService;
  let batchJobId: string;

  const key = (part: 'meta' | 'completed' | 'failed') =>
    `tts-batch:${batchJobId}:${part}`;

  const batch = {
    storyId: randomUUID(),
    voiceId: 'voice-1',
    userId: OWNER,
    isPremium: false,
    provider: 'edgetts' as const,
    paragraphs: [
      { index: 0, text: 'a', hash: 'h0' },
      { index: 1, text: 'b', hash: 'h1' },
    ],
    totalParagraphs: 2,
  };

  beforeAll(() => {
    const url = process.env.REDIS_URL as string;
    redis = new Redis(url, { maxRetriesPerRequest: null });
    queue = new Queue(`tts-batch-state-${randomUUID()}`, {
      connection: { url },
    });
    service = new TtsBatchQueueService(queue, redis);
  });

  beforeEach(async () => {
    batchJobId = await service.queueBatch(batch);
  });

  afterEach(async () => {
    await redis.del(
      key('meta'),
      key('completed'),
      key('failed'),
      `tts-batch:inflight:paid:${batch.storyId}:${batch.voiceId}`,
    );
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
    await service.onModuleDestroy();
  });

  const finalize = (generation: number, status = TtsBatchStatus.COMPLETED) =>
    service.updateBatchMeta(batchJobId, generation, {
      status,
      error: '',
      finalized: true,
    });

  it('finalizes a batch and keeps its paragraphs as long as its metadata', async () => {
    await service.markParagraphCompleted(batchJobId, 0, 'https://audio/0');
    await redis.expire(key('completed'), 40);
    await redis.expire(key('failed'), 40);

    await expect(finalize(0)).resolves.toBe('written');

    await expect(
      service.getBatchSnapshot(batchJobId, OWNER),
    ).resolves.toMatchObject({
      finalized: true,
      totalPositions: 2,
      batch: { completedParagraphs: [{ index: 0 }], failedParagraphs: [] },
    });
    for (const part of ['meta', 'completed', 'failed'] as const) {
      expect(await redis.ttl(key(part))).toBeGreaterThan(
        TTS_BATCH_REDIS_TTL - 60,
      );
    }
  });

  it('rejects a late write from an older generation', async () => {
    await finalize(1);

    await expect(
      service.updateBatchMeta(batchJobId, 0, {
        status: TtsBatchStatus.FAILED,
        error: 'late',
        finalized: false,
      }),
    ).resolves.toBe('stale');

    await expect(redis.hgetall(key('meta'))).resolves.toMatchObject({
      status: TtsBatchStatus.COMPLETED,
      error: '',
      finalized: '1',
      writtenGeneration: '1',
    });
  });

  it('lets a newer generation reopen and replace older state', async () => {
    await finalize(0);

    await expect(
      service.updateBatchMeta(batchJobId, 1, {
        status: TtsBatchStatus.COMPLETED,
        finalized: false,
      }),
    ).resolves.toBe('written');

    await expect(
      service.getBatchSnapshot(batchJobId, OWNER),
    ).resolves.toMatchObject({ finalized: false });
  });

  it('does not recreate an expired batch', async () => {
    await redis.del(key('meta'));

    await expect(finalize(0)).resolves.toBe('missing');

    await expect(redis.exists(key('meta'))).resolves.toBe(0);
  });

  it('stops trusting the finalized flag once a worker without fencing changes the status', async () => {
    await finalize(0);
    await redis.hset(key('meta'), 'status', TtsBatchStatus.FAILED);

    await expect(
      service.getBatchSnapshot(batchJobId, OWNER),
    ).resolves.toMatchObject({ finalized: false });
  });

  it('stops trusting the finalized flag once the paragraphs have expired', async () => {
    await finalize(0);
    await redis.del(key('completed'), key('failed'));

    await expect(
      service.getBatchSnapshot(batchJobId, OWNER),
    ).resolves.toMatchObject({ finalized: false });
  });

  it('marks a paragraph failed only while nothing has completed it', async () => {
    await service.markParagraphCompleted(batchJobId, 0, 'https://audio/0');

    await service.markParagraphFailed(batchJobId, 0);
    await service.markParagraphFailed(batchJobId, 1);

    await expect(redis.sismember(key('failed'), '0')).resolves.toBe(0);
    await expect(redis.sismember(key('failed'), '1')).resolves.toBe(1);
  });

  it('reports a healed paragraph only as completed when clearing its failure did not work', async () => {
    await redis.hset(key('completed'), '0', 'https://audio/0');
    await redis.sadd(key('failed'), '0');

    await expect(
      service.getBatchStatus(batchJobId, OWNER),
    ).resolves.toMatchObject({
      completedParagraphs: [{ index: 0 }],
      failedParagraphs: [],
    });
  });

  it('reports a refused paragraph write to the worker', async () => {
    await redis.set(key('completed'), 'not a hash');

    await expect(
      service.markParagraphCompleted(batchJobId, 0, 'https://audio/0'),
    ).rejects.toThrow('WRONGTYPE');
  });

  it('accepts a stored paragraph whose failure entry cannot be cleared', async () => {
    await redis.set(key('failed'), 'not a set');

    await service.markParagraphCompleted(batchJobId, 0, 'https://audio/0');

    await expect(redis.hget(key('completed'), '0')).resolves.toBe(
      'https://audio/0',
    );
  });

  it('never loses a paragraph that is healed while the snapshot is read', async () => {
    const other = redis.duplicate();
    const writer = new TtsBatchQueueService(queue, other);
    try {
      for (let round = 0; round < 50; round++) {
        await redis.hdel(key('completed'), '1');
        await service.markParagraphFailed(batchJobId, 1);

        const [snapshot] = await Promise.all([
          service.getBatchSnapshot(batchJobId, OWNER),
          writer.markParagraphCompleted(batchJobId, 1, 'https://audio/1'),
        ]);

        const seen = [
          ...snapshot!.batch.completedParagraphs.map(({ index }) => index),
          ...snapshot!.batch.failedParagraphs,
        ];
        expect(seen).toEqual([1]);
      }
    } finally {
      await other.quit();
    }
  });

  describe('self-heal retries', () => {
    const data = (): TtsBatchJobData => ({ ...batch, batchJobId });

    it('knows which generation has a successor', async () => {
      await service.queueRetryBatch(data(), batch.paragraphs, 1);

      await expect(service.hasPendingRetry(batchJobId, 0)).resolves.toBe(true);
      await expect(service.hasPendingRetry(batchJobId, 1)).resolves.toBe(false);

      await (await queue.getJob(`${batchJobId}-retry-1`))!.remove();
      await expect(service.hasPendingRetry(batchJobId, 0)).resolves.toBe(true);
    });

    it('finds a queued retry whose generation marker was never stored', async () => {
      await service.queueRetryBatch(data(), batch.paragraphs, 1);
      await redis.hdel(key('meta'), 'generation');

      await expect(service.hasPendingRetry(batchJobId, 0)).resolves.toBe(true);
    });

    it('keeps the batch open while a retry waits, then finalizes the healed batch', async () => {
      const generate = jest.fn((_story: string, text: string) =>
        text === 'b'
          ? Promise.reject(
              Object.assign(new Error('bad input'), { status: 400 }),
            )
          : Promise.resolve({ audioUrl: `https://audio/${text}` }),
      );
      const jobEvents = {
        emitVoiceParagraphReady: jest.fn(),
        emitVoiceBatchCompleted: jest.fn(),
        emitFailed: jest.fn(),
      };
      const processor = new TtsBatchProcessor(
        service,
        { generateSingleParagraphTTS: generate } as never,
        { recordAttempt: jest.fn(), recordParagraph: jest.fn() } as never,
        jobEvents as never,
      );
      const run = (job: TtsBatchJobData): Promise<TtsBatchJobResult> =>
        processor.process({ data: job, attemptsStarted: 1 } as never);

      await run(data());
      await expect(
        service.getBatchSnapshot(batchJobId, OWNER),
      ).resolves.toMatchObject({
        finalized: false,
        batch: { failedParagraphs: [1] },
      });
      expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();

      const retry = await queue.getJob(`${batchJobId}-retry-1`);
      generate.mockResolvedValue({ audioUrl: 'https://audio/b' });
      await run(retry!.data);

      await expect(
        service.getBatchSnapshot(batchJobId, OWNER),
      ).resolves.toMatchObject({
        finalized: true,
        batch: { status: TtsBatchStatus.COMPLETED, failedParagraphs: [] },
      });
      expect(jobEvents.emitVoiceBatchCompleted).toHaveBeenCalledTimes(1);
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });
  });
});
