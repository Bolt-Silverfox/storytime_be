import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  MAX_RETRY_GENERATIONS,
  TTS_BATCH_QUEUE_NAME,
} from './tts-batch-queue.constants';
import {
  TtsBatchJobData,
  TtsBatchJobResult,
  TtsBatchStatus,
  TtsBatchStatusResponse,
} from './tts-batch-job.interface';
import { TtsBatchQueueService } from './tts-batch-queue.service';
import { TtsMetricsService } from './tts-metrics.service';
import { batchProgress } from './tts-batch-progress';
import { TextToSpeechService } from '../../story/text-to-speech.service';
import { QuotaExhaustedError } from '../errors/quota-exhausted.error';
import { JobEventsService } from '@/notification/services/job-events.service';

export const REDIS_DEADLINE_MS = 3_000;
const RETRY_LOOKUP_ATTEMPTS = 2;

const MAX_CONCURRENT_PER_JOB = 5;

/** Transient (non-quota) retries on the SAME provider before cascading */
const MAX_ATTEMPTS_PER_PROVIDER = 2;

/** Base backoff (ms) between transient retries on the same provider */
const RETRY_BACKOFF_MS = 300;

type TtsProvider = 'elevenlabs' | 'deepgram' | 'edgetts';

/** Provider precedence — used to only advance the shared hint forwards */
const PROVIDER_ORDER: TtsProvider[] = ['elevenlabs', 'deepgram', 'edgetts'];

/** Fallback chain when a provider fails (quota exhaustion or transient errors) */
const PROVIDER_FALLBACK: Record<TtsProvider, TtsProvider[]> = {
  elevenlabs: ['deepgram', 'edgetts'],
  deepgram: ['edgetts'],
  edgetts: [],
};

@Processor(TTS_BATCH_QUEUE_NAME, { concurrency: 3 })
export class TtsBatchProcessor extends WorkerHost {
  private readonly logger = new Logger(TtsBatchProcessor.name);

  constructor(
    private readonly queueService: TtsBatchQueueService,
    private readonly ttsService: TextToSpeechService,
    private readonly metrics: TtsMetricsService,
    private readonly jobEvents: JobEventsService,
  ) {
    super();
  }

  /**
   * Push a paragraph-ready event onto the user's SSE stream. Best-effort: a
   * broadcast failure must never abort the batch, so we only log.
   */
  private emitParagraphReady(
    batchJobId: string,
    userId: string,
    index: number,
    audioUrl: string,
    progress: number,
  ): void {
    try {
      this.jobEvents.emitVoiceParagraphReady(
        batchJobId,
        userId,
        index,
        audioUrl,
        progress,
      );
    } catch (err) {
      this.logger.warn(
        `TTS batch ${batchJobId}: failed to emit SSE paragraph-ready for ${index}`,
        err,
      );
    }
  }

  /** Extract an HTTP status code from a provider error, if present. */
  private extractHttpStatus(reason: unknown): number | undefined {
    if (!reason || typeof reason !== 'object') return undefined;
    const err = reason as Record<string, unknown>;
    if (typeof err.status === 'number') return err.status;
    if (typeof err.statusCode === 'number') return err.statusCode;
    // Axios errors store status on response.status
    const response = err.response as Record<string, unknown> | undefined;
    if (response && typeof response.status === 'number') return response.status;
    return undefined;
  }

  /** Check if a rejection reason indicates quota/payment exhaustion */
  private isQuotaError(reason: unknown): boolean {
    if (reason instanceof QuotaExhaustedError) return true;
    return this.extractHttpStatus(reason) === 402;
  }

  /**
   * Decide whether an error is worth a same-provider retry. Permanent client
   * errors — bad auth, invalid/unsupported input, etc. (HTTP 4xx other than
   * rate-limiting) — will fail identically on retry, so we cascade immediately.
   * Everything else (network blips, timeouts, 5xx, 429 rate limits, and
   * unclassified provider errors) is treated as potentially transient. Quota
   * errors are handled separately by isQuotaError and are never "transient".
   */
  private isTransientError(reason: unknown): boolean {
    if (this.isQuotaError(reason)) return false;
    const status = this.extractHttpStatus(reason);
    if (
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      status !== 429
    ) {
      return false;
    }
    return true;
  }

  /** Resolve duplicate indices for a paragraph from the original job data */
  private getDuplicateIndices(
    paragraphs: TtsBatchJobData['paragraphs'],
    index: number,
  ): number[] {
    return [
      index,
      ...(paragraphs.find((p) => p.index === index)?.duplicateIndices ?? []),
    ];
  }

  private async readBatch(
    batchJobId: string,
  ): Promise<TtsBatchStatusResponse | null | 'unknown'> {
    const batch = await this.withDeadline(
      this.queueService.getBatchStatus(batchJobId),
    ).catch((err: unknown) => {
      this.logger.warn(`TTS batch ${batchJobId}: could not read state`, err);
      return 'timeout' as const;
    });
    return batch === 'timeout' ? 'unknown' : batch;
  }

  private async positionsAlreadyProcessed(
    batchJobId: string,
  ): Promise<Set<number>> {
    const batch = await this.readBatch(batchJobId);
    if (batch === 'unknown' || batch === null) return new Set();
    return new Set([
      ...batch.completedParagraphs.map(({ index }) => index),
      ...batch.failedParagraphs,
    ]);
  }

  private async withDeadline<T>(work: Promise<T>): Promise<T | 'timeout'> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), REDIS_DEADLINE_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async retryState(
    batchJobId: string,
    generation: number,
  ): Promise<'pending' | 'none' | 'unknown'> {
    if (generation >= MAX_RETRY_GENERATIONS) return 'none';
    for (let lookup = 1; lookup <= RETRY_LOOKUP_ATTEMPTS; lookup++) {
      const answer = await this.withDeadline(
        this.queueService.hasPendingRetry(batchJobId, generation),
      ).catch((err: unknown) => {
        this.logger.warn(
          `TTS batch ${batchJobId}: retry lookup ${lookup} failed`,
          err,
        );
        return 'timeout' as const;
      });
      if (answer !== 'timeout') return answer ? 'pending' : 'none';
    }
    return 'unknown';
  }

  private async successorQueued(
    job: Job<TtsBatchJobData>,
    generation: number,
  ): Promise<boolean> {
    const { batchJobId } = job.data;
    if ((job.attemptsStarted ?? 0) <= 1) return false;
    const retry = await this.retryState(batchJobId, generation);
    if (retry === 'unknown') {
      throw new Error(
        `TTS batch ${batchJobId}: could not confirm that no self-heal retry is queued`,
      );
    }
    return retry === 'pending';
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async process(job: Job<TtsBatchJobData>): Promise<TtsBatchJobResult> {
    const {
      batchJobId,
      storyId,
      voiceId,
      userId,
      isGuest,
      isPremium,
      provider,
      paragraphs,
      totalParagraphs,
      retryGeneration,
    } = job.data;

    const generation = retryGeneration ?? 0;

    this.logger.log(
      `Processing TTS batch ${batchJobId} (generation ${generation}): ${paragraphs.length} paragraphs for story ${storyId} with ${provider}`,
    );

    const processedPositions = await this.positionsAlreadyProcessed(batchJobId);
    let completedCount = 0;
    let failedCount = 0;
    // Paragraphs that exhausted the whole provider chain this run — candidates
    // for a delayed self-heal round.
    const failedThisRun: TtsBatchJobData['paragraphs'] = [];
    const unsaved: Array<{ index: number; audioUrl: string }> = [];

    // Shared hint: once we learn a provider is quota-exhausted, later paragraphs
    // start straight from the next provider instead of re-hitting the dead one.
    // It only ever moves forwards through PROVIDER_ORDER.
    // Guests are never served by ElevenLabs, even if the job data asks for it.
    let preferredProvider: TtsProvider =
      isGuest && provider === 'elevenlabs' ? 'deepgram' : provider;

    const advancePreferred = (exhausted: TtsProvider): void => {
      const next = PROVIDER_FALLBACK[exhausted]?.[0];
      if (
        next &&
        PROVIDER_ORDER.indexOf(next) > PROVIDER_ORDER.indexOf(preferredProvider)
      ) {
        preferredProvider = next;
      }
    };

    /**
     * Generate a single paragraph, walking the provider fallback chain.
     * - Transient errors: retried up to MAX_ATTEMPTS_PER_PROVIDER on the SAME
     *   provider (with backoff), then cascade to the next provider.
     * - Quota errors: no point retrying the same provider — cascade immediately.
     * Throws the last error only after the whole chain is exhausted.
     */
    const generateWithFallback = async (
      index: number,
      text: string,
    ): Promise<{ index: number; audioUrl: string }> => {
      const chain: TtsProvider[] = [
        preferredProvider,
        ...PROVIDER_FALLBACK[preferredProvider],
      ];
      let lastError: unknown;

      for (const activeProvider of chain) {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_PROVIDER; attempt++) {
          try {
            const result = await this.ttsService.generateSingleParagraphTTS(
              storyId,
              text,
              voiceId,
              // Guest session ids are not User rows: keep them out of the
              // per-user quota/usage paths.
              isGuest ? undefined : userId,
              { isPremium, providerOverride: activeProvider },
            );
            this.metrics.recordAttempt(activeProvider, 'success');
            return { index, audioUrl: result.audioUrl };
          } catch (err) {
            lastError = err;

            if (this.isQuotaError(err)) {
              this.metrics.recordAttempt(activeProvider, 'quota_error');
              // Quota exhausted — retrying the same provider is pointless.
              this.logger.warn(
                `TTS batch ${batchJobId}: ${activeProvider} quota exhausted for paragraph ${index}, cascading to fallback`,
              );
              advancePreferred(activeProvider);
              break; // move to the next provider in the chain
            }

            const errorMessage =
              err instanceof Error ? err.message : String(err);

            if (!this.isTransientError(err)) {
              // Permanent failure (auth/validation/unsupported input) — a
              // same-provider retry would fail identically, so skip the backoff
              // and cascade straight to the next provider.
              this.metrics.recordAttempt(activeProvider, 'permanent_error');
              this.logger.warn(
                `TTS batch ${batchJobId}: non-transient failure on ${activeProvider} for paragraph ${index} — ${errorMessage}; cascading to fallback without retry`,
              );
              break; // move to the next provider in the chain
            }

            this.metrics.recordAttempt(activeProvider, 'transient_error');
            if (attempt < MAX_ATTEMPTS_PER_PROVIDER) {
              this.logger.warn(
                `TTS batch ${batchJobId}: transient failure on ${activeProvider} for paragraph ${index} (attempt ${attempt}/${MAX_ATTEMPTS_PER_PROVIDER}) — ${errorMessage}; retrying`,
              );
              await this.delay(RETRY_BACKOFF_MS * attempt);
            } else {
              this.logger.warn(
                `TTS batch ${batchJobId}: ${activeProvider} exhausted retries for paragraph ${index} — ${errorMessage}; cascading to fallback`,
              );
            }
          }
        }
      }

      throw lastError;
    };

    for (let i = 0; i < paragraphs.length; i += MAX_CONCURRENT_PER_JOB) {
      const chunk = paragraphs.slice(i, i + MAX_CONCURRENT_PER_JOB);

      const results = await Promise.allSettled(
        chunk.map(({ index, text }) => generateWithFallback(index, text)),
      );

      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        const paragraphIndex = chunk[j].index;
        const allIndices = this.getDuplicateIndices(paragraphs, paragraphIndex);

        if (result.status === 'fulfilled') {
          for (const idx of allIndices) {
            try {
              await this.queueService.markParagraphCompleted(
                batchJobId,
                idx,
                result.value.audioUrl,
              );
            } catch (redisErr) {
              this.logger.error(
                `TTS batch ${batchJobId}: Redis write failed for completed paragraph ${idx}`,
                redisErr,
              );
              unsaved.push({ index: idx, audioUrl: result.value.audioUrl });
            }
          }
          // A generated paragraph stands in for every duplicate position, so
          // count each persisted index — otherwise the counters disagree with
          // the completed/failed sets in Redis whenever duplicates exist.
          completedCount += allIndices.length;
          this.metrics.recordParagraph('completed');
          // Announce each ready position so a live reader can append it to its
          // playlist immediately. Base progress on paragraphs PROCESSED
          // (completed + failed), not just completed — a failed paragraph
          // still advances the batch, so excluding it would stall the bar on
          // a high-failure run. Cap at 99 so the bar never reads 100 before
          // the terminal `completed` event fires.
          allIndices.forEach((idx) => processedPositions.add(idx));
          const progress = batchProgress(
            processedPositions.size,
            totalParagraphs,
          );
          for (const idx of allIndices) {
            this.emitParagraphReady(
              batchJobId,
              userId,
              idx,
              result.value.audioUrl,
              progress,
            );
          }
        } else {
          // Only reached once every provider + retry has been exhausted.
          const errorMessage =
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason);
          this.logger.warn(
            `TTS batch ${batchJobId}: paragraph ${paragraphIndex} failed after all providers — ${errorMessage}`,
          );
          try {
            for (const idx of allIndices) {
              await this.queueService.markParagraphFailed(batchJobId, idx);
            }
          } catch (redisErr) {
            this.logger.error(
              `TTS batch ${batchJobId}: Redis write failed for failed paragraph ${paragraphIndex}`,
              redisErr,
            );
            throw redisErr;
          }
          // Count every duplicate position this paragraph was persisted under,
          // mirroring the completed path so the counters stay consistent with
          // the failed set in Redis.
          failedCount += allIndices.length;
          allIndices.forEach((idx) => processedPositions.add(idx));
          this.metrics.recordParagraph('failed');
          failedThisRun.push(chunk[j]);
        }
      }
    }

    for (const { index, audioUrl } of unsaved) {
      await this.queueService.markParagraphCompleted(
        batchJobId,
        index,
        audioUrl,
      );
    }

    // Self-heal: schedule a delayed follow-up for paragraphs that exhausted the
    // whole provider chain this run, bounded by MAX_RETRY_GENERATIONS so it can
    // never loop. The retry re-uses this batchJobId, so recovered paragraphs
    // heal in place for anyone still polling the batch.
    let retryScheduled = false;
    if (failedThisRun.length > 0 && generation < MAX_RETRY_GENERATIONS) {
      try {
        await this.queueService.queueRetryBatch(
          job.data,
          failedThisRun,
          generation + 1,
        );
        retryScheduled = true;
        this.logger.log(
          `TTS batch ${batchJobId}: scheduled self-heal (generation ${generation + 1}) for ${failedThisRun.length} paragraph(s)`,
        );
      } catch (retryErr) {
        // queueRetryBatch only throws when the enqueue itself failed (its
        // best-effort Redis TTL refresh is caught internally), so reaching here
        // means the retry was NOT scheduled. Rethrow so the batch fails loudly
        // instead of appearing finalized (with a "completed" SSE emit) while
        // paragraphs silently never self-heal.
        this.logger.error(
          `TTS batch ${batchJobId}: failed to schedule self-heal retry`,
          retryErr,
        );
        throw retryErr;
      }
    }

    const successorQueued =
      retryScheduled || (await this.successorQueued(job, generation));

    // Derive the batch status from the AGGREGATE Redis state, not this run's
    // local counts: a retry run only touches a subset and must never clobber an
    // already-partially-good batch back to FAILED. A batch with ANY usable
    // audio is COMPLETED (partial narration is playable per-paragraph); only an
    // all-failed batch is FAILED. An empty error string clears a stale
    // partial-failure note once the batch has fully healed.
    const snapshot = await this.queueService.getBatchStatus(batchJobId);
    const aggregateCompleted =
      snapshot?.completedParagraphs.length ?? completedCount;
    const aggregateFailed = snapshot?.failedParagraphs.length ?? failedCount;
    const totalQueued = snapshot?.totalQueued ?? totalParagraphs;

    const status =
      aggregateCompleted > 0 ? TtsBatchStatus.COMPLETED : TtsBatchStatus.FAILED;

    const stored = await this.queueService.updateBatchMeta(
      batchJobId,
      generation,
      {
        status,
        error:
          aggregateFailed > 0
            ? `${aggregateFailed}/${totalQueued} paragraphs failed`
            : '',
        finalized: snapshot !== null && !successorQueued,
      },
    );

    // Terminal SSE, emitted ONLY when no self-heal retry is still pending —
    // otherwise the reader would stop listening before the healed paragraphs
    // arrive in the next generation. The final generation always fires this,
    // so a reader is never left waiting forever.
    if (!successorQueued && stored !== 'stale') {
      try {
        if (aggregateCompleted > 0) {
          this.jobEvents.emitVoiceBatchCompleted(batchJobId, userId, {
            totalParagraphs: totalQueued,
            completedParagraphs: aggregateCompleted,
            failedParagraphs: aggregateFailed,
          });
        } else {
          this.jobEvents.emitFailed(
            batchJobId,
            userId,
            'voice',
            `All ${totalQueued} paragraphs failed to synthesize`,
          );
        }
      } catch (err) {
        this.logger.warn(
          `TTS batch ${batchJobId}: failed to emit terminal SSE`,
          err,
        );
      }
    }

    this.logger.log(
      `TTS batch ${batchJobId} finished (generation ${generation}): ${completedCount} completed / ${failedCount} failed this run; aggregate ${aggregateCompleted} completed / ${aggregateFailed} failed`,
    );

    return { success: aggregateFailed === 0, completedCount, failedCount };
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<TtsBatchJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) {
      this.logger.error('TTS batch job failed with no job data', error.stack);
      return;
    }

    const { batchJobId, userId } = job.data;
    if (!job.finishedOn) {
      this.logger.warn(
        `TTS batch ${batchJobId} failed (attempt ${job.attemptsMade}), will retry: ${error.message}`,
      );
      return;
    }

    this.logger.error(
      `TTS batch ${batchJobId} permanently failed: ${error.message}`,
      error.stack,
    );

    const generation = job.data.retryGeneration ?? 0;
    const retry = await this.retryState(batchJobId, generation);
    if (retry === 'pending') {
      this.logger.warn(
        `TTS batch ${batchJobId}: a self-heal retry is already scheduled; leaving the batch open`,
      );
      return;
    }
    if (retry === 'unknown') {
      this.logger.error(
        `TTS batch ${batchJobId}: could not confirm that no self-heal retry is queued; leaving the batch open rather than ending streams a retry may still serve`,
      );
      return;
    }

    const aggregate = await this.readBatch(batchJobId);
    const batch = aggregate === 'unknown' ? null : aggregate;
    const completed = batch?.completedParagraphs.length ?? 0;
    const failed = batch?.failedParagraphs.length ?? 0;
    const playable = batch !== null && completed > 0;

    const outcome = await this.withDeadline(
      this.queueService.updateBatchMeta(
        batchJobId,
        generation,
        playable
          ? {
              status: TtsBatchStatus.COMPLETED,
              error: `${failed}/${batch.totalQueued} paragraphs failed`,
              finalized: true,
            }
          : {
              status: TtsBatchStatus.FAILED,
              error: error.message,
              finalized: aggregate !== 'unknown',
            },
      ),
    ).catch((err: unknown) => {
      this.logger.error(`Failed to update batch meta for ${batchJobId}`, err);
      return 'error' as const;
    });

    if (outcome === 'stale') {
      this.logger.warn(
        `TTS batch ${batchJobId}: a newer generation already owns the batch state; leaving it open`,
      );
      return;
    }
    if (outcome === 'timeout') {
      this.logger.error(
        `TTS batch ${batchJobId}: storing the failed state took over ${REDIS_DEADLINE_MS}ms; announcing the failure anyway`,
      );
    }

    // Close out any live reader — otherwise it waits on a stream that will
    // never deliver another paragraph.
    try {
      if (playable) {
        this.jobEvents.emitVoiceBatchCompleted(batchJobId, userId, {
          totalParagraphs: batch.totalQueued,
          completedParagraphs: completed,
          failedParagraphs: failed,
        });
      } else {
        this.jobEvents.emitFailed(batchJobId, userId, 'voice', error.message);
      }
    } catch (err) {
      this.logger.warn(
        `TTS batch ${batchJobId}: failed to emit terminal failure SSE`,
        err,
      );
    }
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error('TTS batch worker error:', error.stack);
  }
}
