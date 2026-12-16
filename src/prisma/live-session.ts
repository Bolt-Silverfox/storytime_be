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
  lockWaitMs: number;
  isolationLevel: Prisma.TransactionIsolationLevel;
} = {
  maxWait: 10_000,
  timeout: 30_000,
  lockWaitMs: 20_000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
};

const lockWaitExhausted = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  (error.code === 'P2028' ||
    (error.meta as { code?: unknown } | undefined)?.code === '55P03');

export async function revokeSessions<T>(
  prisma: PrismaClient,
  lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  revoke: (client: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const { lockWaitMs, ...options } = revocationTransaction;
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${lockWaitMs}ms`}, true)`;
      await lock(tx);
      return revoke(tx);
    }, options);
  } catch (error) {
    if (!lockWaitExhausted(error)) throw error;
    // A writer has held the user row past the lock wait. Revoking without the
    // lock still takes effect for every later write, because writers re-check
    // the session under that lock; only a write already in flight is unordered.
    return revoke(prisma);
  }
}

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
