import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { MAX_RETRY_GENERATIONS } from './tts-batch-queue.constants';
import { TtsBatchProcessor } from './tts-batch.processor';
import {
  JobEvent,
  JobEventsService,
  JobEventType,
} from '@/notification/services/job-events.service';
import { TtsBatchJobData, TtsBatchStatus } from './tts-batch-job.interface';

const makeJob = (
  overrides: Partial<TtsBatchJobData> = {},
): Job<TtsBatchJobData> => {
  const data: TtsBatchJobData = {
    batchJobId: 'batch-1',
    storyId: 'story-1',
    voiceId: 'voice-1',
    userId: 'user-1',
    isPremium: false,
    provider: 'elevenlabs',
    paragraphs: [{ index: 0, text: 'hello', hash: 'h0' }],
    totalParagraphs: 1,
    ...overrides,
  };
  return { data } as unknown as Job<TtsBatchJobData>;
};

describe('TtsBatchProcessor', () => {
  let processor: TtsBatchProcessor;
  let queueService: {
    markParagraphCompleted: jest.Mock;
    markParagraphFailed: jest.Mock;
    updateBatchMeta: jest.Mock;
    getBatchStatus: jest.Mock;
    queueRetryBatch: jest.Mock;
  };
  let ttsService: { generateSingleParagraphTTS: jest.Mock };
  let jobEvents: {
    emitVoiceParagraphReady: jest.Mock;
    emitVoiceBatchCompleted: jest.Mock;
    emitFailed: jest.Mock;
  };

  beforeEach(() => {
    queueService = {
      markParagraphCompleted: jest.fn().mockResolvedValue(undefined),
      markParagraphFailed: jest.fn().mockResolvedValue(undefined),
      updateBatchMeta: jest.fn().mockResolvedValue(undefined),
      // Null snapshot → final status falls back to this run's local counts.
      getBatchStatus: jest.fn().mockResolvedValue(null),
      queueRetryBatch: jest.fn().mockResolvedValue(undefined),
    };
    ttsService = { generateSingleParagraphTTS: jest.fn() };
    jobEvents = {
      emitVoiceParagraphReady: jest.fn(),
      emitVoiceBatchCompleted: jest.fn(),
      emitFailed: jest.fn(),
    };

    processor = new TtsBatchProcessor(
      queueService as never,
      ttsService as never,
      { recordAttempt: jest.fn(), recordParagraph: jest.fn() } as never,
      jobEvents as never,
    );
  });

  describe('guest jobs', () => {
    it('never passes the guest session id to TTS as a userId (no per-user quota rows for sessions)', async () => {
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(
        makeJob({
          userId: 'guest-session-uuid',
          isGuest: true,
          provider: 'deepgram',
        }),
      );

      const [, , , userIdArg, opts] =
        ttsService.generateSingleParagraphTTS.mock.calls[0];
      expect(userIdArg).toBeUndefined();
      expect(opts.providerOverride).not.toBe('elevenlabs');
      // SSE / ownership still keyed by the session id.
      expect(jobEvents.emitVoiceParagraphReady).toHaveBeenCalledWith(
        'batch-1',
        'guest-session-uuid',
        0,
        'https://audio/0',
        expect.any(Number),
      );
    });

    it('never uses ElevenLabs for a guest job even if the job data says elevenlabs', async () => {
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(
        makeJob({
          userId: 'guest-session-uuid',
          isGuest: true,
          provider: 'elevenlabs',
          paragraphs: [
            { index: 0, text: 'a', hash: 'h0' },
            { index: 1, text: 'b', hash: 'h1' },
          ],
          totalParagraphs: 2,
        }),
      );

      const used = ttsService.generateSingleParagraphTTS.mock.calls.map(
        (c) => c[4].providerOverride,
      );
      expect(used).toHaveLength(2);
      expect(used).not.toContain('elevenlabs');
    });

    it('never falls back TO ElevenLabs when a guest provider fails', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue(
        new Error('boom'),
      );
      jest.useFakeTimers({ doNotFake: ['nextTick'] });
      try {
        const p = processor.process(
          makeJob({ isGuest: true, userId: 'g', provider: 'edgetts' }),
        );
        await jest.runAllTimersAsync();
        await p;
      } finally {
        jest.useRealTimers();
      }
      const used = ttsService.generateSingleParagraphTTS.mock.calls.map(
        (c) => c[4].providerOverride,
      );
      expect(used.length).toBeGreaterThan(0);
      expect(used).not.toContain('elevenlabs');
    });

    it('still passes the userId for authenticated jobs', async () => {
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });
      await processor.process(makeJob());
      expect(ttsService.generateSingleParagraphTTS.mock.calls[0][3]).toBe(
        'user-1',
      );
    });
  });

  describe('duplicate outcome counting', () => {
    it('counts every duplicate index on success', async () => {
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      const result = await processor.process(
        makeJob({
          paragraphs: [
            { index: 0, text: 'hi', hash: 'h0', duplicateIndices: [1, 2] },
          ],
          totalParagraphs: 3,
        }),
      );

      // One generated paragraph is persisted to all three positions, and the
      // completed counter must agree with the Redis writes.
      expect(queueService.markParagraphCompleted).toHaveBeenCalledTimes(3);
      expect(result.completedCount).toBe(3);
    });

    it('counts every duplicate index on failure', async () => {
      // The error rejects on every provider, so the paragraph exhausts the whole
      // fallback chain and is marked failed on all its duplicate positions.
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });

      const result = await processor.process(
        makeJob({
          paragraphs: [
            { index: 0, text: 'hi', hash: 'h0', duplicateIndices: [1, 2] },
          ],
          totalParagraphs: 3,
        }),
      );

      expect(queueService.markParagraphFailed).toHaveBeenCalledTimes(3);
      expect(result.failedCount).toBe(3);
    });
  });

  describe('SSE emission', () => {
    it('announces each ready position (including duplicates) then completes', async () => {
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(
        makeJob({
          paragraphs: [
            { index: 0, text: 'hi', hash: 'h0', duplicateIndices: [1, 2] },
          ],
          totalParagraphs: 3,
        }),
      );

      // One generated paragraph lights up all three positions on the stream.
      expect(jobEvents.emitVoiceParagraphReady).toHaveBeenCalledTimes(3);
      for (const idx of [0, 1, 2]) {
        expect(jobEvents.emitVoiceParagraphReady).toHaveBeenCalledWith(
          'batch-1',
          'user-1',
          idx,
          'https://audio/0',
          expect.any(Number),
        );
      }
      // Terminal completion carries the batch tally; no failure emitted.
      expect(jobEvents.emitVoiceBatchCompleted).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        { totalParagraphs: 3, completedParagraphs: 3, failedParagraphs: 0 },
      );
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });

    it('emits a terminal failure when every paragraph fails and no retry remains', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });

      await processor.process(
        makeJob({
          paragraphs: [{ index: 0, text: 'hi', hash: 'h0' }],
          totalParagraphs: 1,
          // Already at the retry ceiling → no self-heal, so terminal fires now.
          retryGeneration: 2,
        }),
      );

      expect(jobEvents.emitVoiceParagraphReady).not.toHaveBeenCalled();
      expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();
      expect(jobEvents.emitFailed).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        'voice',
        expect.any(String),
      );
    });

    it('withholds the terminal event while a self-heal retry is scheduled', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });

      await processor.process(
        makeJob({
          paragraphs: [{ index: 0, text: 'hi', hash: 'h0' }],
          totalParagraphs: 1,
          // generation 0 with a failure → a retry is queued, so neither
          // terminal event may fire yet (the retry generation will send it).
          retryGeneration: 0,
        }),
      );

      expect(queueService.queueRetryBatch).toHaveBeenCalled();
      expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });
  });

  describe('transient-only retry', () => {
    it('does NOT retry the same provider on a non-transient (4xx) error', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });

      const result = await processor.process(makeJob({ totalParagraphs: 1 }));

      // 3 providers in the chain, one attempt each — no same-provider retries.
      expect(ttsService.generateSingleParagraphTTS).toHaveBeenCalledTimes(3);
      expect(result.failedCount).toBe(1);
    });

    it('retries the same provider on a transient (5xx) error', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 503 });

      await processor.process(makeJob({ totalParagraphs: 1 }));

      // 3 providers x 2 attempts each = 6 calls.
      expect(ttsService.generateSingleParagraphTTS).toHaveBeenCalledTimes(6);
    });
  });

  describe('self-heal scheduling failures', () => {
    it('leaves the batch open, with no terminal event, for the next attempt', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });
      queueService.getBatchStatus.mockResolvedValue({
        status: TtsBatchStatus.PROCESSING,
        completedParagraphs: [{ index: 1, audioUrl: 'https://audio/1' }],
        failedParagraphs: [0],
        totalQueued: 2,
      });
      queueService.queueRetryBatch.mockRejectedValue(new Error('queue down'));

      await expect(processor.process(makeJob())).rejects.toThrow('queue down');

      expect(queueService.updateBatchMeta).toHaveBeenCalledTimes(1);
      expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
        'batch-1',
        expect.objectContaining({ finalized: false }),
      );
      expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });

    it('propagates a queueRetryBatch failure instead of swallowing it', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 503 });
      queueService.queueRetryBatch.mockRejectedValue(
        new Error('redis TTL write failed'),
      );

      await expect(
        processor.process(makeJob({ totalParagraphs: 1, retryGeneration: 0 })),
      ).rejects.toThrow('redis TTL write failed');
    });
  });

  describe('finalized flag', () => {
    const batchState = (completed: number[], failed: number[]) => ({
      status: TtsBatchStatus.PROCESSING,
      completedParagraphs: completed.map((index) => ({
        index,
        audioUrl: `https://audio/${index}`,
      })),
      failedParagraphs: failed,
      totalQueued: completed.length + failed.length,
    });
    const storedMeta = () => queueService.updateBatchMeta.mock.calls[0][1];

    it('is set when the run leaves no self-heal retry behind', async () => {
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });
      queueService.getBatchStatus.mockResolvedValue(batchState([0], []));

      await processor.process(makeJob());

      expect(storedMeta()).toMatchObject({
        status: TtsBatchStatus.COMPLETED,
        finalized: true,
      });
    });

    it('is not set while a self-heal retry is scheduled', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });
      queueService.getBatchStatus.mockResolvedValue(batchState([1], [0]));

      await processor.process(makeJob());

      expect(storedMeta()).toMatchObject({ finalized: false });
    });

    it('is set by the last generation even when paragraphs still fail', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });
      queueService.getBatchStatus.mockResolvedValue(batchState([], [0]));

      await processor.process(
        makeJob({ retryGeneration: MAX_RETRY_GENERATIONS }),
      );

      expect(storedMeta()).toMatchObject({
        status: TtsBatchStatus.FAILED,
        finalized: true,
      });
    });

    it('is not set when the stored batch has expired', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });
      queueService.getBatchStatus.mockResolvedValue(null);

      await processor.process(
        makeJob({ retryGeneration: MAX_RETRY_GENERATIONS }),
      );

      expect(storedMeta()).toMatchObject({ finalized: false });
    });

    it('stores no status when the stored batch cannot be read', async () => {
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });
      queueService.getBatchStatus.mockRejectedValue(new Error('redis down'));

      await expect(processor.process(makeJob())).rejects.toThrow('redis down');

      expect(queueService.updateBatchMeta).not.toHaveBeenCalled();
    });
  });

  it("keeps a retry's result when the retry finishes before its parent run does", async () => {
    const completed = new Map<number, string>();
    const failed = new Set<number>();
    let meta: Record<string, unknown> = { status: TtsBatchStatus.PROCESSING };
    queueService.markParagraphCompleted.mockImplementation(
      (_batch: string, index: number, url: string) => {
        completed.set(index, url);
        failed.delete(index);
        return Promise.resolve();
      },
    );
    queueService.markParagraphFailed.mockImplementation(
      (_batch: string, index: number) => {
        failed.add(index);
        return Promise.resolve();
      },
    );
    queueService.getBatchStatus.mockImplementation(() =>
      Promise.resolve({
        status: meta.status,
        completedParagraphs: [...completed].map(([index, audioUrl]) => ({
          index,
          audioUrl,
        })),
        failedParagraphs: [...failed],
        totalQueued: 1,
      }),
    );
    queueService.updateBatchMeta.mockImplementation(
      (_batch: string, updates: Record<string, unknown>) => {
        meta = { ...meta, ...updates };
        return Promise.resolve();
      },
    );
    let retryFinished = false;
    queueService.queueRetryBatch.mockImplementation(
      async (
        data: TtsBatchJobData,
        paragraphs: TtsBatchJobData['paragraphs'],
        retryGeneration: number,
      ) => {
        ttsService.generateSingleParagraphTTS.mockResolvedValue({
          audioUrl: 'https://audio/healed',
        });
        await processor.process(
          makeJob({ ...data, paragraphs, retryGeneration }),
        );
        retryFinished = true;
      },
    );
    ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });

    await processor.process(makeJob());

    expect(retryFinished).toBe(true);
    expect(meta).toEqual({
      status: TtsBatchStatus.COMPLETED,
      error: '',
      finalized: true,
    });
  });

  describe('a completed paragraph that Redis does not store', () => {
    const twoParagraphs = () =>
      makeJob({
        paragraphs: [
          { index: 0, text: 'a', hash: 'h0', duplicateIndices: [2] },
          { index: 1, text: 'b', hash: 'h1' },
        ],
        totalParagraphs: 3,
      });

    beforeEach(() => {
      ttsService.generateSingleParagraphTTS.mockImplementation(
        (_story: string, text: string) =>
          Promise.resolve({ audioUrl: `https://audio/${text}` }),
      );
    });

    const announced = () =>
      jobEvents.emitVoiceParagraphReady.mock.calls.map(([, , index, url]) => [
        index,
        url,
      ]);
    const everyParagraph = [
      [0, 'https://audio/a'],
      [2, 'https://audio/a'],
      [1, 'https://audio/b'],
    ];

    it('is stored again after generation, before the batch state is read', async () => {
      const stored = new Map<number, string>();
      queueService.markParagraphCompleted.mockImplementation(
        (_batch: string, index: number, url: string) => {
          stored.set(index, url);
          return Promise.resolve();
        },
      );
      queueService.markParagraphCompleted.mockRejectedValueOnce(
        new Error('redis write failed'),
      );
      queueService.getBatchStatus.mockImplementation(() =>
        Promise.resolve({
          status: TtsBatchStatus.PROCESSING,
          completedParagraphs: [...stored].map(([index, audioUrl]) => ({
            index,
            audioUrl,
          })),
          failedParagraphs: [],
          totalQueued: 3,
        }),
      );

      await processor.process(twoParagraphs());

      expect(announced()).toEqual([...everyParagraph, [0, 'https://audio/a']]);
      expect(stored.get(0)).toBe('https://audio/a');
      expect(jobEvents.emitVoiceBatchCompleted).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        { totalParagraphs: 3, completedParagraphs: 3, failedParagraphs: 0 },
      );
    });

    it('reaches a client that connected after its announcement, before the batch completes', async () => {
      const stored = new Map<number, string>();
      queueService.markParagraphCompleted.mockImplementation(
        (_batch: string, index: number, url: string) => {
          stored.set(index, url);
          return Promise.resolve();
        },
      );
      queueService.markParagraphCompleted.mockRejectedValueOnce(
        new Error('redis write failed'),
      );
      const stream = new JobEventsService();
      stream.registerReplaySource({
        snapshot: (jobId, userId) =>
          Promise.resolve(
            [...stored].map(([paragraphIndex, audioUrl]) => ({
              type: JobEventType.PROGRESS,
              jobId,
              userId,
              jobType: 'voice' as const,
              result: { paragraphIndex, audioUrl },
              timestamp: new Date(),
            })),
          ),
      });
      const received: Array<number | string> = [];
      ttsService.generateSingleParagraphTTS.mockImplementation(
        async (_story: string, text: string) => {
          if (text === 'p5') {
            stream.subscribeToJobEvents('batch-1', 'user-1').subscribe((m) => {
              const { type, result } = JSON.parse(m.data) as JobEvent;
              received.push(result?.paragraphIndex ?? type);
            });
            await new Promise((resolve) => setImmediate(resolve));
          }
          return { audioUrl: `https://audio/${text}` };
        },
      );

      await new TtsBatchProcessor(
        queueService as never,
        ttsService as never,
        { recordAttempt: jest.fn(), recordParagraph: jest.fn() } as never,
        stream,
      ).process(
        makeJob({
          paragraphs: [0, 1, 2, 3, 4, 5].map((index) => ({
            index,
            text: `p${index}`,
            hash: `h${index}`,
          })),
          totalParagraphs: 6,
        }),
      );

      expect(received).toEqual([1, 2, 3, 4, 5, 0, 'completed']);
    });

    it('fails the attempt only after every paragraph was generated, without recording a batch state', async () => {
      queueService.markParagraphCompleted.mockRejectedValue(
        new Error('redis write failed'),
      );

      await expect(processor.process(twoParagraphs())).rejects.toThrow(
        'redis write failed',
      );

      expect(announced()).toEqual(everyParagraph);
      expect(queueService.updateBatchMeta).not.toHaveBeenCalled();
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
      expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();
    });
  });

  describe('onFailed', () => {
    const failedJob = (finishedOn: number | undefined) =>
      Object.assign(makeJob(), {
        attemptsMade: 1,
        opts: { attempts: 3 },
        finishedOn,
        stalledCounter: 0,
      });

    it('stays silent when BullMQ will retry the job', () => {
      processor.onFailed(failedJob(undefined), new Error('attempt failed'));

      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
      expect(queueService.updateBatchMeta).not.toHaveBeenCalled();
    });

    it('marks the batch failed and ends live streams once no attempt remains, keeping the reason in the log only', () => {
      const logged = jest.spyOn(Logger.prototype, 'error');
      const reason = 'OOM command not allowed when used memory > maxmemory';

      processor.onFailed(failedJob(Date.now()), new Error(reason));

      expect(jobEvents.emitFailed).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        'voice',
        'Audio generation failed',
      );
      expect(queueService.updateBatchMeta).toHaveBeenCalledWith('batch-1', {
        status: TtsBatchStatus.FAILED,
        error: 'Audio generation failed',
        finalized: true,
      });
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining(reason),
        expect.any(String),
      );
      logged.mockRestore();
    });
  });
});
