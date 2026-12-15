import { Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { lockUser } from '@/prisma/live-session';
import { Prisma } from '@prisma/client';
import type { IUserCleanupRepository } from './user-cleanup.repository.interface';

@Injectable()
export class PrismaUserCleanupRepository implements IUserCleanupRepository {
  constructor(private readonly prisma: PrismaService) {}

  async softDeleteUserSessions(userId: string): Promise<Prisma.BatchPayload> {
    return this.prisma.$transaction(
      async (tx) => {
        await lockUser(tx, userId);
        return tx.session.updateMany({
          where: { userId, isDeleted: false },
          data: { isDeleted: true, deletedAt: new Date() },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  async cancelActiveUserSubscriptions(
    userId: string,
  ): Promise<Prisma.BatchPayload> {
    return this.prisma.subscription.updateMany({
      where: { userId, status: 'active' },
      data: { status: 'cancelled', endsAt: new Date() },
    });
  }
}
