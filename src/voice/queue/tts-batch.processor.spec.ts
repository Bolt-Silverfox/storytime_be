import { Job } from 'bullmq';
import { REDIS_DEADLINE_MS, TtsBatchProcessor } from './tts-batch.processor';
import { TtsBatchJobData, TtsBatchStatus } from './tts-batch-job.interface';
import { MAX_RETRY_GENERATIONS } from './tts-batch-queue.constants';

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

const batchState = (completed: number[], failed: number[]) => ({
  status: TtsBatchStatus.PROCESSING,
  completedParagraphs: completed.map((index) => ({
    index,
    audioUrl: `https://audio/${index}`,
  })),
  failedParagraphs: failed,
  totalQueued: completed.length + failed.length,
});

describe('TtsBatchProcessor', () => {
  let processor: TtsBatchProcessor;
  let queueService: {
    markParagraphCompleted: jest.Mock;
    markParagraphFailed: jest.Mock;
    updateBatchMeta: jest.Mock;
    getBatchStatus: jest.Mock;
    queueRetryBatch: jest.Mock;
    hasPendingRetry: jest.Mock;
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
      hasPendingRetry: jest.fn().mockResolvedValue(false),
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

    it('records the batch as finalized when the terminal event is sent', async () => {
      queueService.getBatchStatus.mockResolvedValue(batchState([0], []));
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(makeJob());

      expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
        'batch-1',
        0,
        expect.objectContaining({ finalized: true }),
      );
      expect(
        queueService.updateBatchMeta.mock.invocationCallOrder[0],
      ).toBeLessThan(
        jobEvents.emitVoiceBatchCompleted.mock.invocationCallOrder[0],
      );
    });

    it('reports retry-generation progress on the same whole-batch basis as replay', async () => {
      queueService.getBatchStatus.mockResolvedValue({
        status: TtsBatchStatus.COMPLETED,
        completedParagraphs: [
          { index: 0, audioUrl: 'https://audio/0' },
          { index: 1, audioUrl: 'https://audio/1' },
        ],
        failedParagraphs: [2],
        totalQueued: 3,
      });
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/2',
      });

      await processor.process(
        makeJob({
          paragraphs: [{ index: 2, text: 'c', hash: 'h2' }],
          totalParagraphs: 5,
          retryGeneration: 1,
        }),
      );

      expect(jobEvents.emitVoiceParagraphReady).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        2,
        'https://audio/2',
        60,
      );
    });

    it('does not record the batch as finalized while a self-heal retry is scheduled', async () => {
      ttsService.generateSingleParagraphTTS.mockRejectedValue({ status: 400 });

      await processor.process(makeJob({ retryGeneration: 0 }));

      expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
        'batch-1',
        0,
        expect.objectContaining({ finalized: false }),
      );
    });

    it('never reports less progress than replay while a retry generation heals still-failed paragraphs', async () => {
      queueService.getBatchStatus.mockResolvedValue({
        status: TtsBatchStatus.COMPLETED,
        completedParagraphs: [0, 1, 2, 3].map((index) => ({
          index,
          audioUrl: `https://audio/${index}`,
        })),
        failedParagraphs: [4, 5],
        totalQueued: 6,
      });
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/healed',
      });

      await processor.process(
        makeJob({
          paragraphs: [
            { index: 4, text: 'e', hash: 'h4' },
            { index: 5, text: 'f', hash: 'h5' },
          ],
          totalParagraphs: 6,
          retryGeneration: 1,
        }),
      );

      const progress = jobEvents.emitVoiceParagraphReady.mock.calls.map(
        (call) => call[4] as number,
      );
      expect(progress).toEqual([99, 99]);
    });

    it('counts a paragraph that failed earlier in the same run toward later progress', async () => {
      ttsService.generateSingleParagraphTTS.mockImplementation(
        (_storyId: string, text: string) =>
          text === 'a'
            ? Promise.reject(
                Object.assign(new Error('bad request'), { status: 400 }),
              )
            : Promise.resolve({ audioUrl: 'https://audio/1' }),
      );

      await processor.process(
        makeJob({
          paragraphs: [
            { index: 0, text: 'a', hash: 'h0' },
            { index: 1, text: 'b', hash: 'h1' },
          ],
          totalParagraphs: 2,
        }),
      );

      expect(jobEvents.emitVoiceParagraphReady).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        1,
        'https://audio/1',
        99,
      );
    });

    it('leaves the batch open when a rerun succeeds while the retry an earlier attempt queued is still waiting', async () => {
      jest.useFakeTimers();
      try {
        ttsService.generateSingleParagraphTTS.mockRejectedValueOnce(
          Object.assign(new Error('bad request'), { status: 400 }),
        );
        queueService.getBatchStatus.mockRejectedValue(new Error('timeout'));
        const firstAttempt = processor
          .process(makeJob({ retryGeneration: 0 }))
          .catch((err: unknown) => err);
        await jest.advanceTimersByTimeAsync(60_000);
        await expect(firstAttempt).resolves.toEqual(new Error('timeout'));
        expect(queueService.queueRetryBatch).toHaveBeenCalled();

        queueService.getBatchStatus.mockResolvedValue({
          status: TtsBatchStatus.COMPLETED,
          completedParagraphs: [{ index: 0, audioUrl: 'https://audio/0' }],
          failedParagraphs: [],
          totalQueued: 1,
        });
        queueService.hasPendingRetry.mockResolvedValue(true);
        ttsService.generateSingleParagraphTTS.mockResolvedValue({
          audioUrl: 'https://audio/0',
        });
        await processor.process(
          Object.assign(makeJob({ retryGeneration: 0 }), {
            attemptsStarted: 2,
          }),
        );

        expect(queueService.hasPendingRetry).toHaveBeenCalledWith('batch-1', 0);
        expect(queueService.updateBatchMeta).toHaveBeenLastCalledWith(
          'batch-1',
          0,
          expect.objectContaining({ finalized: false }),
        );
        expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('fails the attempt instead of finalizing when it cannot tell whether a retry is queued', async () => {
      queueService.hasPendingRetry.mockRejectedValue(new Error('redis down'));
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await expect(
        processor.process(Object.assign(makeJob(), { attemptsStarted: 2 })),
      ).rejects.toThrow();

      expect(queueService.updateBatchMeta).not.toHaveBeenCalledWith(
        'batch-1',
        0,
        expect.objectContaining({ finalized: true }),
      );
      expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();
    });

    it('finalizes a first run without asking about a retry no earlier run could have queued', async () => {
      queueService.getBatchStatus.mockResolvedValue(batchState([0], []));
      queueService.hasPendingRetry.mockRejectedValue(new Error('redis down'));
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(Object.assign(makeJob(), { attemptsStarted: 1 }));

      expect(queueService.hasPendingRetry).not.toHaveBeenCalled();
      expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
        'batch-1',
        0,
        expect.objectContaining({ finalized: true }),
      );
      expect(jobEvents.emitVoiceBatchCompleted).toHaveBeenCalled();
    });

    it('finalizes a rerun of the last generation, which can never have a successor, when the retry lookup fails', async () => {
      queueService.getBatchStatus.mockResolvedValue(batchState([0], []));
      queueService.hasPendingRetry.mockRejectedValue(new Error('redis down'));
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(
        Object.assign(makeJob({ retryGeneration: MAX_RETRY_GENERATIONS }), {
          attemptsStarted: 3,
        }),
      );

      expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
        'batch-1',
        MAX_RETRY_GENERATIONS,
        expect.objectContaining({ finalized: true }),
      );
      expect(jobEvents.emitVoiceBatchCompleted).toHaveBeenCalled();
    });

    it('records the writing generation with the final state', async () => {
      queueService.getBatchStatus.mockResolvedValue(batchState([0], []));
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(makeJob({ retryGeneration: 2 }));

      expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
        'batch-1',
        2,
        expect.objectContaining({ finalized: true }),
      );
    });

    it('sends no terminal event when a newer generation already owns the batch', async () => {
      queueService.updateBatchMeta.mockResolvedValue('stale');
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      await processor.process(makeJob());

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

  it('starts generating when the stored progress cannot be read in time', async () => {
    jest.useFakeTimers();
    try {
      queueService.getBatchStatus.mockReturnValueOnce(new Promise(() => {}));
      ttsService.generateSingleParagraphTTS.mockResolvedValue({
        audioUrl: 'https://audio/0',
      });

      const run = processor.process(makeJob());
      await jest.advanceTimersByTimeAsync(REDIS_DEADLINE_MS);
      await run;

      expect(jobEvents.emitVoiceParagraphReady).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  describe('finalized flag', () => {
    const storedMeta = () => queueService.updateBatchMeta.mock.calls[0][2];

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

      expect(announced()).toEqual(everyParagraph);
      expect(stored.get(0)).toBe('https://audio/a');
      expect(jobEvents.emitVoiceBatchCompleted).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        { totalParagraphs: 3, completedParagraphs: 3, failedParagraphs: 0 },
      );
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
      });

    it('finalizes and announces a permanent failure of the last generation even when the retry lookup fails', async () => {
      queueService.hasPendingRetry.mockRejectedValue(new Error('redis down'));
      const job = Object.assign(
        makeJob({ retryGeneration: MAX_RETRY_GENERATIONS }),
        { attemptsMade: 3, opts: { attempts: 3 }, finishedOn: Date.now() },
      );

      await processor.onFailed(job, new Error('out of attempts'));

      expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
        'batch-1',
        MAX_RETRY_GENERATIONS,
        expect.objectContaining({
          status: TtsBatchStatus.FAILED,
          finalized: true,
        }),
      );
      expect(jobEvents.emitFailed).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        'voice',
        'out of attempts',
      );
    });

    it('records a batch that already saved playable audio as completed, not failed', async () => {
      queueService.getBatchStatus.mockResolvedValue({
        status: TtsBatchStatus.PROCESSING,
        completedParagraphs: [{ index: 0, audioUrl: 'https://audio/0' }],
        failedParagraphs: [1],
        totalQueued: 2,
      });

      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(queueService.updateBatchMeta).toHaveBeenCalledWith('batch-1', 0, {
        status: TtsBatchStatus.COMPLETED,
        error: '1/2 paragraphs failed',
        finalized: true,
      });
      expect(jobEvents.emitVoiceBatchCompleted).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        {
          totalParagraphs: 2,
          completedParagraphs: 1,
          failedParagraphs: 1,
        },
      );
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });

    it.each([
      ['rejects', () => Promise.reject(new Error('redis down'))],
      ['never answers', () => new Promise(() => {})],
    ])(
      'does not finalize a permanent failure when the stored batch read %s',
      async (_label, read) => {
        jest.useFakeTimers();
        try {
          queueService.getBatchStatus.mockImplementation(read);

          const handled = processor.onFailed(
            failedJob(Date.now()),
            new Error('out of attempts'),
          );
          await jest.advanceTimersByTimeAsync(REDIS_DEADLINE_MS);
          await handled;

          expect(queueService.updateBatchMeta).toHaveBeenCalledWith(
            'batch-1',
            0,
            expect.objectContaining({ finalized: false }),
          );
          expect(jobEvents.emitFailed).toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it('stays silent when BullMQ will retry the job', async () => {
      await processor.onFailed(
        failedJob(undefined),
        new Error('attempt failed'),
      );

      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
      expect(queueService.updateBatchMeta).not.toHaveBeenCalled();
    });

    it('marks the batch failed and finalized, then ends live streams, once no attempt remains', async () => {
      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(jobEvents.emitFailed).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        'voice',
        'out of attempts',
      );
      expect(queueService.updateBatchMeta).toHaveBeenCalledWith('batch-1', 0, {
        status: TtsBatchStatus.FAILED,
        error: 'out of attempts',
        finalized: true,
      });
    });

    it('sends no failure when a newer generation already wrote the batch state', async () => {
      queueService.updateBatchMeta.mockResolvedValue('stale');

      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });

    it('stores the failed state before announcing it so a late subscriber can replay it', async () => {
      let metaStored = false;
      let metaStoredWhenAnnounced: boolean | undefined;
      queueService.updateBatchMeta.mockImplementation(async () => {
        await Promise.resolve();
        metaStored = true;
      });
      jobEvents.emitFailed.mockImplementation(() => {
        metaStoredWhenAnnounced = metaStored;
      });

      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(metaStoredWhenAnnounced).toBe(true);
    });

    it('leaves the batch open when an already-scheduled self-heal retry still owns it', async () => {
      queueService.hasPendingRetry.mockResolvedValue(true);

      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(queueService.hasPendingRetry).toHaveBeenCalledWith('batch-1', 0);
      expect(queueService.updateBatchMeta).not.toHaveBeenCalled();
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });

    it('does not announce a failure while it cannot tell whether a self-heal retry is queued', async () => {
      jest.useFakeTimers();
      try {
        queueService.hasPendingRetry.mockReturnValue(new Promise(() => {}));

        const handled = processor.onFailed(
          failedJob(Date.now()),
          new Error('out of attempts'),
        );
        await jest.advanceTimersByTimeAsync(REDIS_DEADLINE_MS * 10);
        await handled;

        expect(queueService.updateBatchMeta).not.toHaveBeenCalled();
        expect(jobEvents.emitFailed).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not announce a failure when every retry lookup is refused', async () => {
      queueService.hasPendingRetry.mockRejectedValue(new Error('redis down'));

      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(queueService.updateBatchMeta).not.toHaveBeenCalled();
      expect(jobEvents.emitFailed).not.toHaveBeenCalled();
    });

    it('announces the failure once a repeated lookup confirms no retry is queued', async () => {
      queueService.hasPendingRetry
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockResolvedValueOnce(false);

      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(jobEvents.emitFailed).toHaveBeenCalledWith(
        'batch-1',
        'user-1',
        'voice',
        'out of attempts',
      );
    });

    it('keeps the stream open after a run queued its retry and then failed for good while the lookup stalls', async () => {
      jest.useFakeTimers();
      try {
        ttsService.generateSingleParagraphTTS.mockRejectedValue(
          Object.assign(new Error('bad request'), { status: 400 }),
        );
        queueService.updateBatchMeta.mockRejectedValue(new Error('OOM'));
        const job = Object.assign(makeJob({ retryGeneration: 0 }), {
          attemptsMade: 3,
          opts: { attempts: 3 },
          finishedOn: Date.now(),
        });

        const rejected = expect(processor.process(job)).rejects.toThrow('OOM');
        await jest.advanceTimersByTimeAsync(60_000);
        await rejected;
        expect(queueService.queueRetryBatch).toHaveBeenCalled();

        queueService.hasPendingRetry.mockReturnValue(new Promise(() => {}));
        const handled = processor.onFailed(job, new Error('OOM'));
        await jest.advanceTimersByTimeAsync(REDIS_DEADLINE_MS * 10);
        await handled;

        expect(jobEvents.emitFailed).not.toHaveBeenCalled();
        expect(jobEvents.emitVoiceBatchCompleted).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('announces the failure anyway when storing it does not finish in time', async () => {
      jest.useFakeTimers();
      try {
        queueService.updateBatchMeta.mockReturnValue(new Promise(() => {}));

        const handled = processor.onFailed(
          failedJob(Date.now()),
          new Error('out of attempts'),
        );
        await jest.advanceTimersByTimeAsync(REDIS_DEADLINE_MS);
        await handled;

        expect(jobEvents.emitFailed).toHaveBeenCalledWith(
          'batch-1',
          'user-1',
          'voice',
          'out of attempts',
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('still ends live streams when storing the failed state throws', async () => {
      queueService.updateBatchMeta.mockRejectedValue(new Error('redis down'));

      await processor.onFailed(
        failedJob(Date.now()),
        new Error('out of attempts'),
      );

      expect(jobEvents.emitFailed).toHaveBeenCalled();
    });
  });
});
