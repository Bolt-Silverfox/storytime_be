import { PrismaClient } from '@prisma/client';
import { PrismaService } from './prisma.service';
import { SessionRevokedError } from './live-session';
import { PrismaAvatarRepository } from '@/avatar/repositories/prisma-avatar.repository';
import { PrismaDeviceTokenRepository } from '@/notification/repositories/prisma-device-token.repository';
import { DeviceTokenService } from '@/notification/services/device-token.service';
import { PrismaUserRepository } from '@/user/repositories/prisma-user.repository';
import { PrismaVoiceRepository } from '@/voice/repositories/prisma-voice.repository';
import { PrismaVoiceUserRepository } from '@/voice/repositories/prisma-user.repository';
import { PrismaUserUsageRepository } from '@/voice/repositories/prisma-user-usage.repository';
import {
  createLockObserver,
  untilBlockedByOrSettled,
  clientWithConnections,
} from '@/shared/testing/lock-observer';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb(
  'session liveness under a REPEATABLE READ default (real Postgres)',
  () => {
    const raw = clientWithConnections(process.env.DATABASE_URL, 3);
    const observer = createLockObserver(process.env.DATABASE_URL);
    let repeatableRead: PrismaClient;
    let avatars: PrismaAvatarRepository;
    let users: PrismaUserRepository;
    let voices: PrismaVoiceRepository;
    let devices: DeviceTokenService;
    let voiceUsers: PrismaVoiceUserRepository;
    let usages: PrismaUserUsageRepository;

    beforeAll(() => {
      repeatableRead = clientWithConnections(
        process.env.DATABASE_URL,
        3,
        '-c default_transaction_isolation=repeatable\\ read',
      );
      const prisma = repeatableRead as unknown as PrismaService;
      avatars = new PrismaAvatarRepository(prisma);
      users = new PrismaUserRepository(prisma);
      voices = new PrismaVoiceRepository(prisma);
      devices = new DeviceTokenService(new PrismaDeviceTokenRepository(prisma));
      voiceUsers = new PrismaVoiceUserRepository(prisma);
      usages = new PrismaUserUsageRepository(prisma);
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
      await raw.avatar.deleteMany({ where: { publicId: { startsWith: tag } } });
      await raw.$disconnect();
      await observer.$disconnect();
      await repeatableRead.$disconnect();
    });

    it('runs these repositories on a connection that defaults to REPEATABLE READ', async () => {
      const [{ level }] = await repeatableRead.$queryRaw<{ level: string }[]>`
        SELECT current_setting('transaction_isolation') AS level`;

      expect(level).toBe('repeatable read');
    });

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
        await untilBlockedByOrSettled(
          observer,
          pid,
          contender,
          BLOCKED_WAIT_LIMIT_MS,
        );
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

    const ownVoice = async (userId: string) =>
      (
        await raw.voice.findFirstOrThrow({
          where: { userId },
          select: { id: true },
        })
      ).id;
    const createOwnVoice = async (userId: string) => {
      await raw.voice.create({
        data: { userId, name: 'Dad', type: 'uploaded', url: 'https://cdn/v' },
      });
    };

    const writers: [string, Writer][] = [
      [
        'setting the preferred voice',
        {
          prepare: createOwnVoice,
          write: async (caller) =>
            voiceUsers.updatePreferredVoiceWithInclude(
              caller.userId,
              await ownVoice(caller.userId),
              caller.sessionId,
            ),
          written: async (userId) =>
            (await userRow(userId)).preferredVoiceId !== null,
        },
      ],
      [
        'locking the free-tier voice',
        {
          prepare: async (userId) => {
            await createOwnVoice(userId);
            await raw.userUsage.create({
              data: { userId, currentMonth: '2026-12' },
            });
          },
          write: async (caller) =>
            usages.lockSecondVoiceIfNull(
              caller.userId,
              await ownVoice(caller.userId),
              caller.sessionId,
            ),
          written: async (userId) =>
            (await raw.userUsage.findUniqueOrThrow({ where: { userId } }))
              .selectedSecondVoiceId !== null,
        },
      ],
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
      '%s is refused when the session is deleted while it waits for the user row',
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

    it.each(writers)(
      '%s is kept when the session is deleted after the write commits',
      async (_label, { prepare, write, written }) => {
        const caller = await newUserWithSession();
        await prepare?.(caller.userId);

        const { settled: writing } = await contendWhileUserRowHeld(
          caller.userId,
          () => Promise.resolve(),
          () => write(caller),
        );
        await writing;
        await raw.session.delete({ where: { id: caller.sessionId } });

        expect(await written(caller.userId)).toBe(true);
      },
    );

    it('reserves a voice behind a reservation that holds the voice-upload lock and then inserts its voice', async () => {
      const caller = await newUserWithSession();
      let reserving: Promise<unknown> | undefined;

      await raw.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${caller.userId}`}))`;
        reserving = voices.createUploadedVoiceWithinCap(
          caller,
          { userId: caller.userId, name: 'New', type: 'uploaded' },
          5,
        );
        await untilBlockedByOrSettled(
          observer,
          pid,
          reserving,
          BLOCKED_WAIT_LIMIT_MS,
        );
        await tx.voice.create({
          data: { userId: caller.userId, name: 'Old', type: 'uploaded' },
        });
      });

      await expect(reserving).resolves.toMatchObject({ name: 'New' });
      expect(await raw.voice.count({ where: { userId: caller.userId } })).toBe(
        2,
      );
    });
  },
);
