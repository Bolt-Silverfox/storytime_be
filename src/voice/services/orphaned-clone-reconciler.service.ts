import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ElevenLabsTTSProvider } from '../providers/eleven-labs-tts.provider';
import {
  VOICE_REPOSITORY,
  IVoiceRepository,
  RetiredClone,
} from '../repositories';
import { VoiceResponseMapper } from './voice-response.mapper';

const RETRY_AFTER_MS = 60 * 60_000;
const BATCH = 50;

type Outcome = 'deleted' | 'kept';

export type CloneReconcileSummary = Record<Outcome | 'failed', number>;

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

@Injectable()
export class OrphanedCloneReconciler {
  private readonly logger = new Logger(OrphanedCloneReconciler.name);

  constructor(
    @Inject(VOICE_REPOSITORY)
    private readonly voices: IVoiceRepository,
    private readonly elevenLabs: ElevenLabsTTSProvider,
    private readonly mapper: VoiceResponseMapper,
  ) {}

  @Cron(CronExpression.EVERY_HOUR, { name: 'orphanedCloneReconcile' })
  async reconcileOnSchedule(): Promise<void> {
    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(
        `Orphaned clone reconciliation failed: ${describeError(error)}`,
      );
    }
  }

  async reconcile(now = Date.now()): Promise<CloneReconcileSummary> {
    const summary: CloneReconcileSummary = { deleted: 0, kept: 0, failed: 0 };
    const retired = await this.voices.findRetiredClones(
      new Date(now - RETRY_AFTER_MS),
      BATCH,
    );
    for (const clone of retired) {
      try {
        const outcome = await this.settle(clone, now);
        if (outcome) summary[outcome]++;
      } catch (error) {
        summary.failed++;
        this.logger.error(
          `Could not delete orphaned ElevenLabs voice ${clone.elevenLabsVoiceId}: ${describeError(error)}`,
        );
      }
    }
    if (summary.deleted + summary.kept + summary.failed) {
      this.logger.log(
        `Orphaned clone reconciliation: ${JSON.stringify(summary)}`,
      );
    }
    return summary;
  }

  private async settle(
    clone: RetiredClone,
    now: number,
  ): Promise<Outcome | null> {
    const { id, elevenLabsVoiceId } = clone;
    if (!(await this.voices.claimRetiredClone(clone, new Date(now)))) {
      return null;
    }
    if (
      this.mapper.findVoiceConfig(elevenLabsVoiceId) ||
      (await this.voices.isElevenLabsIdUsedByAnotherVoice(
        elevenLabsVoiceId,
        id,
      ))
    ) {
      await this.voices.forgetRetiredClone(id, elevenLabsVoiceId);
      return 'kept';
    }
    if (await this.voices.isVoiceSelected(id)) return 'kept';
    await this.elevenLabs.deleteVoice(elevenLabsVoiceId);
    await this.voices.forgetRetiredClone(id, elevenLabsVoiceId);
    return 'deleted';
  }
}
