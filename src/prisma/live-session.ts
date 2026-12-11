import { UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export class SessionRevokedError extends UnauthorizedException {
  constructor() {
    super('Session has been revoked');
  }
}

export async function lockUserForLiveSession(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionId: string,
): Promise<{ isEmailVerified: boolean }> {
  const [user] = await tx.$queryRaw<{ isEmailVerified: boolean }[]>`
    SELECT "isEmailVerified" FROM users WHERE id = ${userId} FOR UPDATE`;
  const live =
    user &&
    (await tx.session.count({
      where: { id: sessionId, userId, isDeleted: false },
    }));
  if (!live) throw new SessionRevokedError();
  return user;
}
