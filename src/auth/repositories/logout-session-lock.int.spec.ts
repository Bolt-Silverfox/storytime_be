import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '@/prisma/prisma.service';
import { TokenService } from '../services/token.service';
import { revocationTransaction } from '@/prisma/live-session';
import { PrismaUserRepository } from '@/user/repositories/prisma-user.repository';
import { PrismaUserCleanupRepository } from '@/shared/repositories/prisma-user-cleanup.repository';
import { PrismaAuthRepository } from './prisma-auth.repository';
import {
  createLockObserver,
  untilBlockedByOrSettled,
  clientWithConnections,
} from '@/shared/testing/lock-observer';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('logout and the user-row lock (real Postgres)', () => {
  const prisma = clientWithConnections(
    process.env.DATABASE_URL,
    3,
  ) as unknown as PrismaService;
  const raw = clientWithConnections(process.env.DATABASE_URL, 3);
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

  const tokens = new TokenService(
    new JwtService({ secret: 'int-secret' }),
    repository,
    new ConfigService(),
  );
  const PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS = 5_000;
  const TEST_LIMIT_MS = 20_000;

  const revocationsByToken: [
    string,
    (userId: string, sessionId: string) => Promise<boolean>,
  ][] = [
    ['logout', (_userId, sessionId) => tokens.deleteSession(sessionId)],
    ['logout-all', (userId) => tokens.deleteAllUserSessions(userId)],
  ];

  const revokeWhileUserRowHeld = async (
    label: string,
    revoke: (userId: string, sessionId: string) => Promise<boolean>,
    holdMs: number,
  ) => {
    const email = `${tag}_held_${holdMs}_${label.replace(/\W/g, '')}@example.com`;
    const user = await raw.user.create({ data: { email, passwordHash: 'x' } });
    const session = await raw.session.create({
      data: {
        userId: user.id,
        token: `${email}_token`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    let revocation: Promise<boolean> | undefined;
    await raw.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
        revocation = revoke(user.id, session.id);
        revocation.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, holdMs));
      },
      { timeout: TEST_LIMIT_MS },
    );
    return {
      revocation: revocation as Promise<boolean>,
      remaining: () =>
        raw.session.count({ where: { id: session.id, isDeleted: false } }),
    };
  };

  const revocationsOfEveryKind: [
    string,
    (userId: string, sessionId: string) => Promise<boolean>,
  ][] = [
    ...revocationsByToken,
    [
      'revoking the other sessions',
      (userId) =>
        repository.deleteOtherSessions(userId, 'another').then(() => true),
    ],
    [
      'account deletion',
      (userId) => users.deleteAllUserSessions(userId).then(() => true),
    ],
    [
      'the user-deleted cleanup',
      (userId) => cleanup.softDeleteUserSessions(userId).then(() => true),
    ],
  ];

  it.each(revocationsOfEveryKind)(
    '%s waits out a writer holding the user row past the default transaction timeout',
    async (label, revoke) => {
      const { revocation, remaining } = await revokeWhileUserRowHeld(
        label,
        revoke,
        PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS + 1_000,
      );

      await expect(revocation).resolves.toBe(true);
      expect(await remaining()).toBe(0);
    },
    TEST_LIMIT_MS,
  );

  it.each(revocationsOfEveryKind)(
    '%s still revokes, without the user row, when a writer holds that row past the lock wait',
    async (label, revoke) => {
      const email = `${tag}_fallback_${label.replace(/\W/g, '')}@example.com`;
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
      const lockWait = revocationTransaction.lockWaitMs;
      revocationTransaction.lockWaitMs = 500;
      let outcome: unknown;
      let liveWhileHeld = -1;
      try {
        await raw.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
            const revocation = revoke(user.id, session.id);
            revocation.catch(() => undefined);
            outcome = await Promise.race([
              revocation,
              new Promise((resolve) =>
                setTimeout(() => resolve('still waiting'), 3_000),
              ),
            ]);
            liveWhileHeld = await tx.session.count({
              where: { id: session.id, isDeleted: false },
            });
          },
          { timeout: TEST_LIMIT_MS },
        );
      } finally {
        revocationTransaction.lockWaitMs = lockWait;
      }

      expect(outcome).toBe(true);
      expect(liveWhileHeld).toBe(0);
    },
    TEST_LIMIT_MS,
  );

  it('two overlapping logouts of one session both succeed', async () => {
    const email = `${tag}_overlap@example.com`;
    const user = await raw.user.create({ data: { email, passwordHash: 'x' } });
    const session = await raw.session.create({
      data: {
        userId: user.id,
        token: `${email}_token`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    let logouts: Promise<boolean[]> | undefined;

    await raw.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      logouts = Promise.all([
        tokens.deleteSession(session.id),
        tokens.deleteSession(session.id),
      ]);
      await untilBlockedByOrSettled(
        observer,
        pid,
        logouts,
        BLOCKED_WAIT_LIMIT_MS,
        2,
      );
    });

    expect((await logouts)?.sort()).toEqual([false, true]);
    expect(await raw.session.count({ where: { id: session.id } })).toBe(0);
  });
});
