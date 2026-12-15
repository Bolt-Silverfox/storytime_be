import { PrismaClient } from '@prisma/client';
import { PrismaService } from './prisma.service';
import { SessionRevokedError } from './live-session';
import { PrismaAuthRepository } from '@/auth/repositories/prisma-auth.repository';
import { PrismaAvatarRepository } from '@/avatar/repositories/prisma-avatar.repository';
import { PrismaDeviceTokenRepository } from '@/notification/repositories/prisma-device-token.repository';
import { DeviceTokenService } from '@/notification/services/device-token.service';
import { PrismaUserCleanupRepository } from '@/shared/repositories/prisma-user-cleanup.repository';
import { PrismaUserRepository } from '@/user/repositories/prisma-user.repository';
import { PrismaVoiceRepository } from '@/voice/repositories/prisma-voice.repository';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

const repeatableReadUrl = (databaseUrl: string): string => {
  const url = new URL(databaseUrl);
  url.searchParams.set(
    'options',
    '-c default_transaction_isolation=repeatable\\ read',
  );
  return url.toString();
};

describeDb(
  'session liveness under a REPEATABLE READ default (real Postgres)',
  () => {
    const raw = new PrismaClient();
    let repeatableRead: PrismaClient;
    let auth: PrismaAuthRepository;
    let avatars: PrismaAvatarRepository;
    let users: PrismaUserRepository;
    let voices: PrismaVoiceRepository;
    let cleanup: PrismaUserCleanupRepository;
    let devices: DeviceTokenService;

    beforeAll(() => {
      repeatableRead = new PrismaClient({
        datasources: {
          db: { url: repeatableReadUrl(process.env.DATABASE_URL ?? '') },
        },
      });
      const prisma = repeatableRead as unknown as PrismaService;
      auth = new PrismaAuthRepository(prisma);
      avatars = new PrismaAvatarRepository(prisma);
      users = new PrismaUserRepository(prisma);
      voices = new PrismaVoiceRepository(prisma);
      cleanup = new PrismaUserCleanupRepository(prisma);
      devices = new DeviceTokenService(new PrismaDeviceTokenRepository(prisma));
    });

    const tag = `rrlive_${Date.now()}`;
    let counter = 0;
    const BLOCKED_WAIT_LIMIT_MS = 5000;

    afterAll(async () => {
      await raw.kid.deleteMany({
        where: { parent: { email: { startsWith: tag } } },
      });
      await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
      await raw.avatar.deleteMany({ where: { name: { startsWith: tag } } });
      await raw.$disconnect();
      await repeatableRead.$disconnect();
    });

    it('runs these repositories on a connection that defaults to REPEATABLE READ', async () => {
      const [{ level }] = await repeatableRead.$queryRaw<{ level: string }[]>`
        SELECT current_setting('transaction_isolation') AS level`;

      expect(level).toBe('repeatable read');
    });

    const untilBlockedByOrSettled = async (
      lockHolderPid: number,
      contender: Promise<unknown>,
    ) => {
      let settled = false;
      const markSettled = () => {
        settled = true;
      };
      contender.then(markSettled, markSettled);
      const deadline = Date.now() + BLOCKED_WAIT_LIMIT_MS;
      while (!settled) {
        const [{ blocked }] = await raw.$queryRaw<{ blocked: bigint }[]>`
          SELECT count(*) AS blocked FROM pg_stat_activity
          WHERE ${lockHolderPid}::int = ANY(pg_blocking_pids(pid))`;
        if (blocked > 0n) return;
        if (Date.now() > deadline) {
          throw new Error(
            `the contender neither settled nor waited on backend ${lockHolderPid} within ${BLOCKED_WAIT_LIMIT_MS}ms`,
          );
        }
      }
    };

    const newUserWithSession = async () => {
      const email = `${tag}_${counter++}@example.com`;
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
      return { userId: user.id, sessionId: session.id };
    };

    const contendWhileUserRowHeld = async (
      userId: string,
      commitWhileHeld: (
        tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0],
      ) => Promise<unknown>,
      contend: () => Promise<unknown>,
    ) => {
      let contender: Promise<unknown> | undefined;
      await raw.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
        contender = contend();
        await untilBlockedByOrSettled(pid, contender);
        await commitWhileHeld(tx);
      });
      return { settled: contender as Promise<unknown> };
    };

    type Writer = {
      write: (caller: {
        userId: string;
        sessionId: string;
      }) => Promise<unknown>;
      written: (userId: string) => Promise<boolean>;
      prepare?: (userId: string) => Promise<void>;
    };

    const kidAvatar = async (userId: string) =>
      (await raw.kid.findFirstOrThrow({ where: { parentId: userId } }))
        .avatarId;
    const userRow = (userId: string) =>
      raw.user.findUniqueOrThrow({ where: { id: userId } });

    const writers: [string, Writer][] = [
      [
        "replacing the user's avatar",
        {
          write: (caller) =>
            avatars.replaceAndAssignUserAvatar(
              caller.userId,
              `${tag}_${counter++}`,
              { url: 'https://cdn/a.png', isSystemAvatar: false },
              caller,
            ),
          written: async (userId) => (await userRow(userId)).avatarId !== null,
        },
      ],
      [
        "replacing a kid's avatar",
        {
          prepare: async (userId) => {
            await raw.kid.create({ data: { parentId: userId, name: 'Kid' } });
          },
          write: async (caller) =>
            avatars.replaceAndAssignKidAvatar(
              (
                await raw.kid.findFirstOrThrow({
                  where: { parentId: caller.userId },
                })
              ).id,
              `${tag}_${counter++}`,
              { url: 'https://cdn/k.png', isSystemAvatar: false },
              caller,
            ),
          written: async (userId) => (await kidAvatar(userId)) !== null,
        },
      ],
      [
        'uploading an avatar',
        {
          write: (caller) =>
            users.createAndAssignAvatar(
              caller.userId,
              caller.sessionId,
              'https://cdn/u.png',
              `${tag}_${counter++}`,
            ),
          written: async (userId) => (await userRow(userId)).avatarId !== null,
        },
      ],
      [
        'reserving an uploaded voice',
        {
          write: (caller) =>
            voices.createUploadedVoiceWithinCap(
              caller,
              { userId: caller.userId, name: 'Dad', type: 'uploaded' },
              5,
            ),
          written: async (userId) =>
            (await raw.voice.count({ where: { userId } })) > 0,
        },
      ],
      [
        'completing an uploaded voice',
        {
          prepare: async (userId) => {
            await raw.voice.create({
              data: { userId, name: 'Dad', type: 'uploaded' },
            });
          },
          write: async (caller) =>
            voices.completeUploadedVoice(
              caller,
              (
                await raw.voice.findFirstOrThrow({
                  where: { userId: caller.userId },
                })
              ).id,
              { url: 'https://cdn/v.mp3' },
            ),
          written: async (userId) =>
            (await raw.voice.count({ where: { userId, url: { not: null } } })) >
            0,
        },
      ],
      [
        'setting a PIN',
        {
          write: (caller) =>
            users.setPinUnderLiveSession(caller.userId, caller.sessionId, 'h'),
          written: async (userId) => (await userRow(userId)).pinHash !== null,
        },
      ],
      [
        'registering a device token',
        {
          write: (caller) =>
            devices.registerDeviceToken(caller.userId, caller.sessionId, {
              token: `${tag}_${counter++}`,
              platform: 'ios',
            }),
          written: async (userId) =>
            (await raw.deviceToken.count({ where: { userId } })) > 0,
        },
      ],
    ];

    it.each(writers)(
      '%s is refused when logout commits while it waits for the user row',
      async (_label, { prepare, write, written }) => {
        const caller = await newUserWithSession();
        await prepare?.(caller.userId);

        const { settled: writing } = await contendWhileUserRowHeld(
          caller.userId,
          (tx) => tx.session.delete({ where: { id: caller.sessionId } }),
          () => write(caller),
        );

        await expect(writing).rejects.toBeInstanceOf(SessionRevokedError);
        expect(await written(caller.userId)).toBe(false);
      },
    );

    const revocations: [string, (userId: string) => Promise<unknown>][] = [
      ['logout-all', (userId) => auth.deleteAllUserSessions(userId)],
      [
        'revoking the other sessions',
        (userId) => auth.deleteOtherSessions(userId, 'another-session'),
      ],
      ['account deletion', (userId) => users.deleteAllUserSessions(userId)],
      [
        'the user-deleted cleanup',
        (userId) => cleanup.softDeleteUserSessions(userId),
      ],
    ];

    it.each(revocations)(
      '%s also revokes a session created while it waited for the user row',
      async (_label, revoke) => {
        const { userId } = await newUserWithSession();
        const lateToken = `${tag}_${counter++}_late`;

        const { settled: revoking } = await contendWhileUserRowHeld(
          userId,
          (tx) =>
            tx.session.create({
              data: {
                userId,
                token: lateToken,
                expiresAt: new Date(Date.now() + 60_000),
              },
            }),
          () => revoke(userId),
        );
        await revoking;

        expect(
          await raw.session.count({
            where: { userId, isDeleted: false },
          }),
        ).toBe(0);
      },
    );

    it('logout still revokes a session that was updated while it waited for the user row', async () => {
      const { userId, sessionId } = await newUserWithSession();

      const { settled: loggingOut } = await contendWhileUserRowHeld(
        userId,
        (tx) =>
          tx.session.update({
            where: { id: sessionId },
            data: { expiresAt: new Date(Date.now() + 120_000) },
          }),
        () => auth.deleteSession(sessionId),
      );
      await loggingOut;

      expect(await raw.session.count({ where: { id: sessionId } })).toBe(0);
    });
  },
);
