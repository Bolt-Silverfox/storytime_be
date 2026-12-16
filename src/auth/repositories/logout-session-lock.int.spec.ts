import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { PrismaUserRepository } from '@/user/repositories/prisma-user.repository';
import { PrismaUserCleanupRepository } from '@/shared/repositories/prisma-user-cleanup.repository';
import { PrismaAuthRepository } from './prisma-auth.repository';
import {
  createLockObserver,
  untilBlockedByOrSettled,
  withConnections,
} from '@/shared/testing/lock-observer';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('logout and the user-row lock (real Postgres)', () => {
  const prisma = new PrismaService();
  const raw = new PrismaClient({
    datasources: {
      db: { url: withConnections(process.env.DATABASE_URL, 3) },
    },
  });
  const observer = createLockObserver(process.env.DATABASE_URL);
  const repository = new PrismaAuthRepository(prisma);
  const users = new PrismaUserRepository(prisma);
  const cleanup = new PrismaUserCleanupRepository(prisma);
  const tag = `logoutlock_${Date.now()}`;
  const BLOCKED_WAIT_LIMIT_MS = 5000;

  afterAll(async () => {
    await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
    await raw.$disconnect();
    await observer.$disconnect();
  });

  const revocations: [
    string,
    (userId: string, sessionId: string) => Promise<unknown>,
  ][] = [
    ['logout', (_userId, sessionId) => repository.deleteSession(sessionId)],
    ['logout-all', (userId) => repository.deleteAllUserSessions(userId)],
    [
      'revoking the other sessions',
      (userId) => repository.deleteOtherSessions(userId, 'another-session'),
    ],
    ['account deletion', (userId) => users.deleteAllUserSessions(userId)],
    [
      'the user-deleted cleanup',
      (userId) => cleanup.softDeleteUserSessions(userId),
    ],
  ];

  it.each(revocations)(
    '%s waits for a write holding the user row before it revokes the session',
    async (label, revoke) => {
      const email = `${tag}_${label.replace(/\W/g, '')}@example.com`;
      const user = await raw.user.create({
        data: { email, passwordHash: 'x' },
      });
      const session = await raw.session.create({
        data: {
          userId: user.id,
          token: `${email}_token`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const live = { id: session.id, isDeleted: false };
      let revocation: Promise<unknown> | undefined;
      let liveWhileHeld = 0;

      await raw.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
        revocation = revoke(user.id, session.id);
        await untilBlockedByOrSettled(
          observer,
          pid,
          revocation,
          BLOCKED_WAIT_LIMIT_MS,
        );
        liveWhileHeld = await tx.session.count({ where: live });
      });
      await revocation;

      expect(liveWhileHeld).toBe(1);
      expect(await raw.session.count({ where: live })).toBe(0);
    },
  );
});
