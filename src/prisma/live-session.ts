import { UnauthorizedException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

export class SessionRevokedError extends UnauthorizedException {
  constructor() {
    super('Session has been revoked');
  }
}

export interface LiveSessionRef {
  userId: string;
  sessionId: string;
}

export async function isSessionLive(
  client: Prisma.TransactionClient | PrismaClient,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const live = await client.session.count({
    where: {
      id: sessionId,
      userId,
      isDeleted: false,
      deletedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  return live > 0;
}

export const revocationTransaction: {
  maxWait: number;
  timeout: number;
  isolationLevel: Prisma.TransactionIsolationLevel;
} = {
  maxWait: 10_000,
  timeout: 30_000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

export async function lockUser(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
}

export async function lockUserForLiveSession(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionId: string,
): Promise<{ isEmailVerified: boolean }> {
  const [user] = await tx.$queryRaw<{ isEmailVerified: boolean }[]>`
    SELECT "isEmailVerified" FROM users WHERE id = ${userId} FOR UPDATE`;
  if (!user || !(await isSessionLive(tx, userId, sessionId))) {
    throw new SessionRevokedError();
  }
  return user;
}
