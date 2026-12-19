import {
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import type { Voice } from '@prisma/client';
import {
  SetPreferredVoiceDto,
  VoiceResponseDto,
  VoiceSourceType,
  VoiceType,
  VOICE_TYPE_MIGRATION_MAP,
} from '../dto/voice.dto';
import { VOICE_CONFIG } from '../voice.constants';
import { VoiceResponseMapper } from './voice-response.mapper';
import {
  VOICE_REPOSITORY,
  IVoiceRepository,
  VOICE_USER_REPOSITORY,
  IVoiceUserRepository,
} from '../repositories';

function systemVoiceKey(voiceId: string): VoiceType | undefined {
  const key: string = VOICE_TYPE_MIGRATION_MAP[voiceId] ?? voiceId;
  return Object.values<string>(VoiceType).includes(key)
    ? (key as VoiceType)
    : undefined;
}

/**
 * Manages a parent's preferred (default) voice selection.
 *
 * Extracted verbatim from VoiceService (setPreferredVoice / getPreferredVoice).
 */
@Injectable()
export class VoicePreferenceService {
  constructor(
    @Inject(VOICE_REPOSITORY)
    private readonly voiceRepository: IVoiceRepository,
    @Inject(VOICE_USER_REPOSITORY)
    private readonly userRepository: IVoiceUserRepository,
    private readonly mapper: VoiceResponseMapper,
  ) {}

  // --- Set preferred voice for a user (Parent) ---
  async setPreferredVoice(
    userId: string,
    dto: SetPreferredVoiceDto,
    sessionId: string,
  ): Promise<VoiceResponseDto> {
    const voice = await this.findSelectableVoice(userId, dto.voiceId);
    const result =
      voice &&
      (await this.userRepository.updatePreferredVoiceWithInclude(
        userId,
        voice.id,
        sessionId,
      ));

    if (!result) {
      throw new NotFoundException(
        `Voice "${dto.voiceId}" not found. Please select a valid voice.`,
      );
    }

    if (!result.preferredVoice) {
      throw new InternalServerErrorException(
        'Preferred voice was set but could not be loaded.',
      );
    }

    return this.mapper.toVoiceResponseWithKey(result.preferredVoice);
  }

  async assertSelectableVoice(userId: string, voiceId: string): Promise<void> {
    if (
      !systemVoiceKey(voiceId) &&
      !(await this.findSelectableVoice(userId, voiceId))
    ) {
      throw new NotFoundException(
        `Voice "${voiceId}" not found. Please select a valid voice.`,
      );
    }
  }

  private async findSelectableVoice(
    userId: string,
    voiceId: string,
  ): Promise<Voice | null> {
    const key = systemVoiceKey(voiceId);
    const voice = key
      ? await this.voiceRepository.findSystemVoiceByElevenLabsId(
          VOICE_CONFIG[key].elevenLabsId,
        )
      : await this.voiceRepository.findFirstByIdNotDeleted(voiceId);
    return voice && (voice.userId === null || voice.userId === userId)
      ? voice
      : null;
  }

  // --- Get the preferred voice for a user ---
  async getPreferredVoice(userId: string): Promise<VoiceResponseDto> {
    const user = await this.userRepository.findByIdWithPreferredVoice(userId);

    if (!user || !user.preferredVoice) {
      return {
        id: 'default',
        name: 'default',
        displayName: 'Default Voice',
        type: VoiceSourceType.ELEVENLABS,
        previewUrl: undefined,
        voiceAvatar: undefined,
        elevenLabsVoiceId: undefined,
      };
    }

    return this.mapper.toVoiceResponseWithKey(user.preferredVoice);
  }
}
