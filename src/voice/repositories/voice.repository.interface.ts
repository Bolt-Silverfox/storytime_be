import type { Voice, Prisma } from '@prisma/client';
import type { LiveSessionRef } from '@/prisma/live-session';

export interface RetiredClone {
  id: string;
  elevenLabsVoiceId: string;
  deletedAt: Date;
}

// ==================== Repository Interface ====================
export interface IVoiceRepository {
  // Create a voice record and return the full row
  createVoice(data: Prisma.VoiceUncheckedCreateInput): Promise<Voice>;

  // Create a voice record, selecting only its id
  createVoiceReturningId(
    data: Prisma.VoiceUncheckedCreateInput,
  ): Promise<{ id: string }>;

  // Atomically create an uploaded voice only if the user holds fewer than
  // `cap` completed or recently reserved uploaded voices; returns null when at the cap
  createUploadedVoiceWithinCap(
    caller: LiveSessionRef,
    data: Prisma.VoiceUncheckedCreateInput,
    cap: number,
  ): Promise<Voice | null>;

  completeUploadedVoice(
    caller: LiveSessionRef,
    id: string,
    data: Prisma.VoiceUncheckedUpdateInput,
  ): Promise<Voice>;

  isSessionLive(caller: LiveSessionRef): Promise<boolean>;

  updateVoice(
    id: string,
    data: Prisma.VoiceUncheckedUpdateInput,
  ): Promise<Voice>;

  // Permanently remove a voice row (used to release a failed reservation)
  hardDeleteVoice(id: string): Promise<void>;

  retireUnreleasedClone(id: string, elevenLabsVoiceId: string): Promise<void>;

  findRetiredClones(before: Date, take: number): Promise<RetiredClone[]>;

  claimRetiredClone(clone: RetiredClone, at: Date): Promise<boolean>;

  forgetRetiredClone(id: string, elevenLabsVoiceId: string): Promise<void>;

  isVoiceSelected(id: string): Promise<boolean>;

  // List a user's non-deleted voices
  findManyByUserNotDeleted(userId: string): Promise<Voice[]>;

  // Find a user's non-deleted voice by its ElevenLabs voice id
  findFirstByUserAndElevenLabsId(
    userId: string,
    elevenLabsVoiceId: string,
  ): Promise<Voice | null>;

  // Find a non-deleted system voice (userId null) by its ElevenLabs voice id
  findSystemVoiceByElevenLabsId(
    elevenLabsVoiceId: string,
  ): Promise<Voice | null>;

  // Find a non-deleted voice by id
  findFirstByIdNotDeleted(id: string): Promise<Voice | null>;

  // Find non-deleted system voices (userId null) by a set of ElevenLabs voice ids
  findSystemVoicesByElevenLabsIds(
    elevenLabsVoiceIds: string[],
  ): Promise<Voice[]>;

  // Find a non-deleted voice by id (findUnique semantics)
  findUniqueByIdNotDeleted(id: string): Promise<Voice | null>;

  // Find a non-deleted system voice id (userId null) by its ElevenLabs voice id
  findSystemVoiceIdByElevenLabsId(
    elevenLabsVoiceId: string,
  ): Promise<{ id: string } | null>;

  // Find id + elevenLabsVoiceId pairs for a set of voice ids
  findVoiceIdElevenLabsPairs(
    ids: string[],
  ): Promise<Array<{ id: string; elevenLabsVoiceId: string | null }>>;

  // Find the elevenLabsVoiceId for a non-deleted voice by id
  findElevenLabsIdById(
    id: string,
  ): Promise<{ elevenLabsVoiceId: string | null } | null>;

  findByIdAndUser(id: string, userId: string): Promise<Voice | null>;

  softDeleteOwnedIfUnreferenced(
    id: string,
    userId: string,
    options?: { releaseOwnersFreeTierLock: boolean },
  ): Promise<boolean>;

  clearElevenLabsVoiceId(id: string, userId: string): Promise<void>;

  isElevenLabsIdUsedByAnotherVoice(
    elevenLabsVoiceId: string,
    excludedVoiceId: string,
  ): Promise<boolean>;

  isElevenLabsIdOfUploadedVoice(elevenLabsVoiceId: string): Promise<boolean>;
}

export const VOICE_REPOSITORY = Symbol('VOICE_REPOSITORY');
