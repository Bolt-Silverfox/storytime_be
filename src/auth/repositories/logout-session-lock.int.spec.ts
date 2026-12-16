import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '@/prisma/prisma.service';
import { TokenService } from '../services/token.service';
import { PrismaUserRepository } from '@/user/repositories/prisma-user.repository';
import { PrismaUserCleanupRepository } from '@/shared/repositories/prisma-user-cleanup.repository';
import { PrismaAuthRepository } from './prisma-auth.repository';
import { revocationTransaction } from '@/prisma/live-session';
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
    [
      'logout-all',
      (userId, sessionId) =>
        repository.deleteAllSessionsOfLiveSession(userId, sessionId),
    ],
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
  const TEST_LIMIT_MS = 20_000;
  const REVOKED_WHILE_HELD_WITHIN_MS = 3_500;

  const revocationsByToken: [
    string,
    (userId: string, sessionId: string) => Promise<boolean>,
  ][] = [
    ['logout', (_userId, sessionId) => tokens.deleteSession(sessionId)],
    [
      'logout-all',
      (userId, sessionId) => tokens.deleteAllUserSessions(userId, sessionId),
    ],
  ];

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
      let outcome: unknown;
      let liveWhileHeld = -1;
      await raw.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
          const revocation = revoke(user.id, session.id);
          revocation.catch(() => undefined);
          outcome = await Promise.race([
            revocation,
            new Promise((resolve) =>
              setTimeout(
                () => resolve('still waiting'),
                REVOKED_WHILE_HELD_WITHIN_MS,
              ),
            ),
          ]);
          liveWhileHeld = await tx.session.count({
            where: { id: session.id, isDeleted: false },
          });
        },
        { timeout: TEST_LIMIT_MS },
      );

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

  it('logout-all from a session revoked while it waited leaves the successor session alone', async () => {
    const email = `${tag}_successor@example.com`;
    const user = await raw.user.create({ data: { email, passwordHash: 'x' } });
    const admitted = await raw.session.create({
      data: {
        userId: user.id,
        token: `${email}_admitted`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    let loggingOut: Promise<boolean> | undefined;

    const successor = await raw.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      loggingOut = tokens.deleteAllUserSessions(user.id, admitted.id);
      loggingOut.catch(() => undefined);
      await untilBlockedByOrSettled(
        observer,
        pid,
        loggingOut,
        BLOCKED_WAIT_LIMIT_MS,
      );
      await tx.session.delete({ where: { id: admitted.id } });
      return tx.session.create({
        data: {
          userId: user.id,
          token: `${email}_successor`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    });

    await expect(loggingOut).resolves.toBe(false);
    expect(await raw.session.count({ where: { id: successor.id } })).toBe(1);
  });

  it(
    'logout-all without the user row does not revoke a session issued after its own was revoked',
    async () => {
      const email = `${tag}_fallback_successor@example.com`;
      const user = await raw.user.create({
        data: { email, passwordHash: 'x' },
      });
      const admitted = await raw.session.create({
        data: {
          userId: user.id,
          token: `${email}_admitted`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let holder: Promise<string> | undefined;
      const interleaving = clientWithConnections(
        process.env.DATABASE_URL,
        3,
      ).$extends({
        query: {
          session: {
            async deleteMany({ args, query }) {
              release();
              await holder;
              return query(args);
            },
          },
        },
      });
      const lockWait = revocationTransaction.lockWaitMs;
      revocationTransaction.lockWaitMs = 300;
      try {
        let loggingOut: Promise<boolean> | undefined;
        holder = raw.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
            loggingOut = new PrismaAuthRepository(
              interleaving as unknown as PrismaService,
            ).deleteAllSessionsOfLiveSession(user.id, admitted.id);
            loggingOut.catch(() => undefined);
            await released;
            await tx.session.delete({ where: { id: admitted.id } });
            const successor = await tx.session.create({
              data: {
                userId: user.id,
                token: `${email}_successor`,
                expiresAt: new Date(Date.now() + 60_000),
              },
            });
            return successor.id;
          },
          { timeout: TEST_LIMIT_MS },
        );
        const successorId = await holder;

        await expect(loggingOut).resolves.toBe(false);
        expect(await raw.session.count({ where: { id: successorId } })).toBe(1);
      } finally {
        revocationTransaction.lockWaitMs = lockWait;
        await interleaving.$disconnect();
      }
    },
    TEST_LIMIT_MS,
  );

  it.each([
    ['marked deleted', { isDeleted: true }],
    ['stamped deleted', { deletedAt: new Date() }],
    ['expired', { expiresAt: new Date(Date.now() - 1_000) }],
  ])('logout-all from a session %s revokes nothing', async (label, state) => {
    const email = `${tag}_dead_${label.replace(/\W/g, '')}@example.com`;
    const user = await raw.user.create({
      data: { email, passwordHash: 'x' },
    });
    const caller = await raw.session.create({
      data: {
        userId: user.id,
        token: `${email}_caller`,
        expiresAt: new Date(Date.now() + 60_000),
        ...state,
      },
    });
    const other = await raw.session.create({
      data: {
        userId: user.id,
        token: `${email}_other`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    await expect(
      repository.deleteAllSessionsOfLiveSession(user.id, caller.id),
    ).resolves.toBe(false);
    expect(await raw.session.count({ where: { id: other.id } })).toBe(1);
  });
});
