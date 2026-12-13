import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import {
  isSessionLive,
  LiveSessionRef,
  lockUserForLiveSession,
} from '@/prisma/live-session';
import type {
  IVoiceRepository,
  RetiredClone,
} from './voice.repository.interface';
import type { Voice, Prisma } from '@prisma/client';
import { lockVoiceForDelete } from './voice-row-lock';
import { VoiceSourceType } from '../dto/voice.dto';
import { PENDING_VOICE_GRACE_MS } from '../voice.constants';

export const HIDE_PENDING_UPLOADS: Prisma.VoiceWhereInput = {
  NOT: { type: 'uploaded', url: null },
};

@Injectable()
export class PrismaVoiceRepository implements IVoiceRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createVoice(data: Prisma.VoiceUncheckedCreateInput): Promise<Voice> {
    return this.prisma.voice.create({ data });
  }

  async createVoiceReturningId(
    data: Prisma.VoiceUncheckedCreateInput,
  ): Promise<{ id: string }> {
    return this.prisma.voice.create({
      data,
      select: { id: true },
    });
  }

  async createUploadedVoiceWithinCap(
    { userId, sessionId }: LiveSessionRef,
    data: Prisma.VoiceUncheckedCreateInput,
    cap: number,
  ): Promise<Voice | null> {
    return this.prisma.$transaction(async (tx) => {
      await lockUserForLiveSession(tx, userId, sessionId);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${userId}`}))`;
      const cutoff = new Date(Date.now() - PENDING_VOICE_GRACE_MS);
      await tx.voice.deleteMany({
        where: {
          userId,
          type: 'uploaded',
          url: null,
          elevenLabsVoiceId: null,
          createdAt: { lt: cutoff },
        },
      });
      const existing = await tx.voice.count({
        where: {
          userId,
          type: 'uploaded',
          isDeleted: false,
          OR: [{ url: { not: null } }, { createdAt: { gte: cutoff } }],
        },
      });
      if (existing >= cap) return null;
      return tx.voice.create({ data });
    });
  }

  async completeUploadedVoice(
    { userId, sessionId }: LiveSessionRef,
    id: string,
    data: Prisma.VoiceUncheckedUpdateInput,
  ): Promise<Voice> {
    return this.prisma.$transaction(async (tx) => {
      await lockUserForLiveSession(tx, userId, sessionId);
      return tx.voice.update({ where: { id }, data });
    });
  }

  isSessionLive({ userId, sessionId }: LiveSessionRef): Promise<boolean> {
    return isSessionLive(this.prisma, userId, sessionId);
  }

  async updateVoice(
    id: string,
    data: Prisma.VoiceUncheckedUpdateInput,
  ): Promise<Voice> {
    return this.prisma.voice.update({ where: { id }, data });
  }

  async hardDeleteVoice(id: string): Promise<void> {
    await this.prisma.voice.delete({ where: { id } });
  }

  async retireUnreleasedClone(
    id: string,
    elevenLabsVoiceId: string,
  ): Promise<void> {
    await this.prisma.voice.update({
      where: { id },
      data: { isDeleted: true, deletedAt: new Date(), elevenLabsVoiceId },
    });
  }

  async findRetiredClones(before: Date, take: number): Promise<RetiredClone[]> {
    const rows = await this.prisma.voice.findMany({
      where: {
        type: VoiceSourceType.UPLOADED,
        isDeleted: true,
        elevenLabsVoiceId: { not: null },
        deletedAt: { lt: before },
      },
      select: { id: true, elevenLabsVoiceId: true, deletedAt: true },
      orderBy: { deletedAt: 'asc' },
      take,
    });
    return rows as RetiredClone[];
  }

  async claimRetiredClone(clone: RetiredClone, at: Date): Promise<boolean> {
    const { count } = await this.prisma.voice.updateMany({
      where: {
        id: clone.id,
        isDeleted: true,
        elevenLabsVoiceId: clone.elevenLabsVoiceId,
        deletedAt: clone.deletedAt,
      },
      data: { deletedAt: at },
    });
    return count === 1;
  }

  async forgetRetiredClone(
    id: string,
    elevenLabsVoiceId: string,
  ): Promise<void> {
    await this.prisma.voice.updateMany({
      where: { id, elevenLabsVoiceId },
      data: { elevenLabsVoiceId: null },
    });
  }

  async isVoiceSelected(id: string): Promise<boolean> {
    const selected = await this.prisma.voice.count({
      where: {
        id,
        OR: [
          { usersPreferring: { some: {} } },
          { kidsPreferring: { some: {} } },
          { usersWithAsSecond: { some: {} } },
        ],
      },
    });
    return selected > 0;
  }

  async findManyByUserNotDeleted(userId: string): Promise<Voice[]> {
    return this.prisma.voice.findMany({
      where: { userId, isDeleted: false, ...HIDE_PENDING_UPLOADS },
    });
  }

  async findFirstByUserAndElevenLabsId(
    userId: string,
    elevenLabsVoiceId: string,
  ): Promise<Voice | null> {
    return this.prisma.voice.findFirst({
      where: {
        userId: userId,
        elevenLabsVoiceId: elevenLabsVoiceId,
        isDeleted: false,
      },
    });
  }

  async findSystemVoiceByElevenLabsId(
    elevenLabsVoiceId: string,
  ): Promise<Voice | null> {
    return this.prisma.voice.findFirst({
      where: {
        elevenLabsVoiceId,
        userId: null,
        isDeleted: false,
      },
    });
  }

  async findFirstByIdNotDeleted(id: string): Promise<Voice | null> {
    return this.prisma.voice.findFirst({
      where: { id, isDeleted: false, ...HIDE_PENDING_UPLOADS },
    });
  }

  async findSystemVoicesByElevenLabsIds(
    elevenLabsVoiceIds: string[],
  ): Promise<Voice[]> {
    return this.prisma.voice.findMany({
      where: {
        elevenLabsVoiceId: { in: elevenLabsVoiceIds },
        userId: null,
        isDeleted: false,
      },
    });
  }

  async findUniqueByIdNotDeleted(id: string): Promise<Voice | null> {
    return this.prisma.voice.findFirst({
      where: { id, isDeleted: false, ...HIDE_PENDING_UPLOADS },
    });
  }

  async findSystemVoiceIdByElevenLabsId(
    elevenLabsVoiceId: string,
  ): Promise<{ id: string } | null> {
    return this.prisma.voice.findFirst({
      where: { elevenLabsVoiceId, isDeleted: false, userId: null },
      select: { id: true },
    });
  }

  async findVoiceIdElevenLabsPairs(
    ids: string[],
  ): Promise<Array<{ id: string; elevenLabsVoiceId: string | null }>> {
    return this.prisma.voice.findMany({
      where: { id: { in: ids } },
      select: { id: true, elevenLabsVoiceId: true },
    });
  }

  async findElevenLabsIdById(
    id: string,
  ): Promise<{ elevenLabsVoiceId: string | null } | null> {
    return this.prisma.voice.findFirst({
      where: { id, isDeleted: false, ...HIDE_PENDING_UPLOADS },
      select: { elevenLabsVoiceId: true },
    });
  }

  async findByIdAndUser(id: string, userId: string): Promise<Voice | null> {
    return this.prisma.voice.findFirst({ where: { id, userId } });
  }

  async softDeleteOwnedIfUnreferenced(
    id: string,
    userId: string,
    options?: { releaseOwnersFreeTierLock: boolean },
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // Postgres re-reads the references only in a statement that starts after this lock is granted.
      await lockVoiceForDelete(tx, id);
      const { count } = await tx.voice.updateMany({
        where: {
          id,
          userId,
          isDeleted: false,
          usersPreferring: { none: {} },
          kidsPreferring: { none: {} },
          usersWithAsSecond: {
            none: options?.releaseOwnersFreeTierLock
              ? { userId: { not: userId } }
              : {},
          },
        },
        data: { isDeleted: true, deletedAt: new Date() },
      });
      if (count === 0) {
        return false;
      }
      if (options?.releaseOwnersFreeTierLock) {
        await tx.userUsage.updateMany({
          where: { userId, selectedSecondVoiceId: id },
          data: { selectedSecondVoiceId: null },
        });
      }
      return true;
    });
  }

  async clearElevenLabsVoiceId(id: string, userId: string): Promise<void> {
    await this.prisma.voice.updateMany({
      where: { id, userId },
      data: { elevenLabsVoiceId: null },
    });
  }

  async isElevenLabsIdUsedByAnotherVoice(
    elevenLabsVoiceId: string,
    excludedVoiceId: string,
  ): Promise<boolean> {
    const other = await this.prisma.voice.findFirst({
      where: {
        elevenLabsVoiceId,
        isDeleted: false,
        id: { not: excludedVoiceId },
      },
      select: { id: true },
    });
    return other !== null;
  }

  async isElevenLabsIdOfUploadedVoice(
    elevenLabsVoiceId: string,
  ): Promise<boolean> {
    const uploaded = await this.prisma.voice.findFirst({
      where: { elevenLabsVoiceId, type: VoiceSourceType.UPLOADED },
      select: { id: true },
    });
    return uploaded !== null;
  }
}
