import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AppEvents, UserVoicesRetiredEvent } from '@/shared/events';
import { errorKind } from '@/shared/utils/error-kind';
import { VoiceLibraryService } from '../services/voice-library.service';

@Injectable()
export class VoiceRetirementListener {
  private readonly logger = new Logger(VoiceRetirementListener.name);

  constructor(private readonly voiceLibrary: VoiceLibraryService) {}

  @OnEvent(AppEvents.USER_VOICES_RETIRED, { async: true })
  async releaseRetiredVoices({
    userId,
    voiceIds,
  }: UserVoicesRetiredEvent): Promise<void> {
    for (const voiceId of voiceIds) {
      try {
        await this.voiceLibrary.deleteVoice(userId, voiceId);
      } catch (error) {
        if (error instanceof NotFoundException) continue;
        this.logger.warn(
          `Retired voice ${voiceId} still has a sample or clone to delete: ${errorKind(error)}`,
        );
      }
    }
  }
}
