import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import {
  clientWithConnections,
  createLockObserver,
  untilBlockedByOrSettled,
} from '@/shared/testing/lock-observer';
import { PrismaAuthRepository } from './prisma-auth.repository';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const BLOCKED_WAIT_LIMIT_MS = 5000;

describeDb('PrismaAuthRepository verified-email claim (real Postgres)', () => {
  const prisma = clientWithConnections(process.env.DATABASE_URL, 4);
  const observer = createLockObserver(process.env.DATABASE_URL);
  const repo = new PrismaAuthRepository(prisma as unknown as PrismaService);
  const tag = `claim-${randomUUID()}`;
  let counter = 0;

  const newEmail = () => `${tag}-${counter++}@example.com`;
  const sessionData = (userId: string) => ({
    userId,
    token: `${tag}-${randomUUID()}`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const holdWhile = async (
    hold: (tx: PrismaClient) => Promise<void>,
    contend: () => Promise<unknown>,
  ) => {
    let contender: Promise<unknown> = Promise.resolve();
    let settledWhileHeld = false;
    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      await hold(tx as unknown as PrismaClient);
      let settled = false;
      contender = contend().finally(() => {
        settled = true;
      });
      contender.catch(() => undefined);
      await untilBlockedByOrSettled(
        observer,
        pid,
        contender,
        BLOCKED_WAIT_LIMIT_MS,
      );
      settledWhileHeld = settled;
    });
    return { contender, settledWhileHeld };
  };

  afterAll(async () => {
    await prisma.kid.deleteMany({
      where: { parent: { email: { startsWith: tag } } },
    });
    await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
    await observer.$disconnect();
  });

  it('replaces every credential a registrant planted on an unverified account and keeps its kids', async () => {
    const registrant = await prisma.user.create({
      data: {
        email: newEmail(),
        passwordHash: 'registrant-hash',
        hasLocalPassword: true,
        googleId: `${tag}-g`,
        appleId: `${tag}-a`,
        pinHash: 'registrant-pin',
        biometricsEnabled: true,
        onboardingStatus: 'pin_setup',
      },
    });
    await prisma.session.create({ data: sessionData(registrant.id) });
    await prisma.deviceToken.create({
      data: { userId: registrant.id, token: `${tag}-device`, platform: 'ios' },
    });
    await prisma.kid.create({ data: { parentId: registrant.id, name: 'k' } });

    expect(
      await repo.claimUnverifiedAccount(
        registrant.id,
        registrant.email.toUpperCase(),
        'replacement-hash',
      ),
    ).toBe('claimed');

    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: registrant.id } }),
    ).toMatchObject({
      isEmailVerified: true,
      passwordHash: 'replacement-hash',
      hasLocalPassword: false,
      googleId: null,
      appleId: null,
      pinHash: null,
      biometricsEnabled: false,
      onboardingStatus: 'profile_setup',
    });
    expect(
      await prisma.session.count({ where: { userId: registrant.id } }),
    ).toBe(0);
    expect(
      await prisma.deviceToken.count({ where: { userId: registrant.id } }),
    ).toBe(0);
    expect(await prisma.kid.count({ where: { parentId: registrant.id } })).toBe(
      1,
    );
  });

  it('leaves a verified account and an account whose email moved untouched', async () => {
    const verified = await prisma.user.create({
      data: { email: newEmail(), passwordHash: 'kept', isEmailVerified: true },
    });
    const moved = await prisma.user.create({
      data: { email: newEmail(), passwordHash: 'kept' },
    });

    expect(
      await repo.claimUnverifiedAccount(verified.id, verified.email, 'new'),
    ).toBe('already-verified');
    expect(await repo.claimUnverifiedAccount(moved.id, newEmail(), 'new')).toBe(
      'email-moved',
    );
    expect(
      await prisma.user.findMany({
        where: { id: { in: [verified.id, moved.id] } },
        select: { passwordHash: true },
      }),
    ).toEqual([{ passwordHash: 'kept' }, { passwordHash: 'kept' }]);
  });

  it('waits for the voice-upload lock of the user before claiming', async () => {
    const user = await prisma.user.create({
      data: { email: newEmail(), passwordHash: 'h' },
    });

    const { contender, settledWhileHeld } = await holdWhile(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${user.id}`}))`;
      },
      () => repo.claimUnverifiedAccount(user.id, user.email, 'new'),
    );

    expect(settledWhileHeld).toBe(false);
    await expect(contender).resolves.toBe('claimed');
  });

  it('revokes a session that was created while the claim waited for the lock', async () => {
    const user = await prisma.user.create({
      data: { email: newEmail(), passwordHash: 'h' },
    });

    const { contender, settledWhileHeld } = await holdWhile(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${user.id}`}))`;
        await tx.session.create({ data: sessionData(user.id) });
      },
      () => repo.claimUnverifiedAccount(user.id, user.email, 'new'),
    );

    expect(settledWhileHeld).toBe(false);
    await expect(contender).resolves.toBe('claimed');
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
  });

  it('creates an email-bound session for a verified active account', async () => {
    const user = await prisma.user.create({
      data: { email: newEmail(), passwordHash: 'h', isEmailVerified: true },
    });

    const session = await repo.createSessionForVerifiedEmail(
      sessionData(user.id),
      user.email.toUpperCase(),
    );

    expect(session?.userId).toBe(user.id);
  });

  it.each([
    ['unverified', { isEmailVerified: false }],
    ['suspended', { isSuspended: true }],
    ['deleted', { isDeleted: true }],
  ])(
    'refuses an email-bound session for a %s account',
    async (_label, flags) => {
      const user = await prisma.user.create({
        data: {
          email: newEmail(),
          passwordHash: 'h',
          isEmailVerified: true,
          ...flags,
        },
      });

      expect(
        await repo.createSessionForVerifiedEmail(
          sessionData(user.id),
          user.email,
        ),
      ).toBeNull();
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
        0,
      );
    },
  );

  it('refuses an email-bound session once the account moved to another email', async () => {
    const user = await prisma.user.create({
      data: { email: newEmail(), passwordHash: 'h', isEmailVerified: true },
    });

    expect(
      await repo.createSessionForVerifiedEmail(
        sessionData(user.id),
        newEmail(),
      ),
    ).toBeNull();
  });

  it('refuses an email-bound session paused behind a suspension that then commits', async () => {
    const user = await prisma.user.create({
      data: { email: newEmail(), passwordHash: 'h', isEmailVerified: true },
    });

    const { contender, settledWhileHeld } = await holdWhile(
      async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: { isSuspended: true },
        });
      },
      () =>
        repo.createSessionForVerifiedEmail(sessionData(user.id), user.email),
    );

    expect(settledWhileHeld).toBe(false);
    await expect(contender).resolves.toBeNull();
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
  });
});
