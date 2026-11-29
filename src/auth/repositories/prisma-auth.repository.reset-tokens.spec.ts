import { randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaAuthRepository } from './prisma-auth.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenType } from '../dto/auth.dto';

const url = process.env.RESET_TOKENS_SCRATCH_DATABASE_URL;
const d = url ? describe : describe.skip;
const run = randomBytes(8).toString('hex');
const own = (name: string) => `${name}.${run}`;
const domain = `rt${run}.test`;
const applicationName = `rt-reset-tokens-${run}`;

d('PrismaAuthRepository reset tokens (scratch DB)', () => {
  let prisma: PrismaClient;
  let repo: PrismaAuthRepository;
  const users = [
    { id: own('rt-owner'), email: `RT-Owner@${domain}` },
    { id: own('rt-under'), email: `rtxowner@${domain}` },
    { id: own('rt-other'), email: `rt-other@${domain}` },
  ];
  const expiresAt = new Date(Date.now() + 3600_000);

  beforeAll(async () => {
    const runUrl = new URL(url!);
    runUrl.searchParams.set('application_name', applicationName);
    prisma = new PrismaClient({ datasources: { db: { url: String(runUrl) } } });
    await prisma.$connect();
    repo = new PrismaAuthRepository(prisma as unknown as PrismaService);
  });

  beforeEach(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: users.map((u) => u.id) } },
    });
    await prisma.user.createMany({
      data: users.map((u) => ({ ...u, passwordHash: 'x' })),
    });
    await prisma.token.createMany({
      data: [
        {
          userId: own('rt-owner'),
          token: own('rt-1'),
          type: TokenType.PASSWORD_RESET,
          expiresAt,
        },
        {
          userId: own('rt-owner'),
          token: own('rt-2'),
          type: TokenType.VERIFICATION,
          expiresAt,
        },
        {
          userId: own('rt-under'),
          token: own('rt-3'),
          type: TokenType.PASSWORD_RESET,
          expiresAt,
        },
        {
          userId: own('rt-other'),
          token: own('rt-4'),
          type: TokenType.PASSWORD_RESET,
          expiresAt,
        },
      ],
    });
  });

  afterAll(async () => {
    try {
      await prisma.user.deleteMany({
        where: { id: { in: users.map((u) => u.id) } },
      });
    } finally {
      await prisma.$disconnect();
    }
  });

  const remaining = async () =>
    (
      await prisma.token.findMany({
        where: { userId: { in: users.map((u) => u.id) } },
        select: { token: true },
        orderBy: { token: 'asc' },
      })
    ).map((t) => t.token);

  const found = async (email: string) =>
    (await repo.findTokensByUserEmail(email, TokenType.PASSWORD_RESET))
      .map((t) => t.token)
      .sort();

  it('finds only the reset tokens of the account whose email matches in any casing', async () => {
    expect(await found(`rt-owner@${domain}`)).toEqual([own('rt-1')]);
  });

  it('treats LIKE wildcards in the email literally', async () => {
    expect(await found(`rt_owner@${domain}`)).toEqual([]);
    expect(await found(`%@${domain}`)).toEqual([]);
  });

  it('replaces the reset codes of one user with a new code in one step, keeping other types and users', async () => {
    await repo.replaceUserToken({
      userId: own('rt-owner'),
      token: own('rt-new'),
      expiresAt,
      type: TokenType.PASSWORD_RESET,
    });

    expect(await remaining()).toEqual([
      own('rt-2'),
      own('rt-3'),
      own('rt-4'),
      own('rt-new'),
    ]);
  });

  it('keeps the previous code when the replacement cannot be stored', async () => {
    await expect(
      repo.replaceUserToken({
        userId: own('rt-owner'),
        token: own('rt-4'),
        expiresAt,
        type: TokenType.PASSWORD_RESET,
      }),
    ).rejects.toMatchObject({ code: 'P2002' });

    expect(await remaining()).toEqual([
      own('rt-1'),
      own('rt-2'),
      own('rt-3'),
      own('rt-4'),
    ]);
  });

  it('leaves exactly one live reset code when two replacements for one user race', async () => {
    const observer = new PrismaClient({ datasources: { db: { url } } });
    let releaseBlocker!: () => void;
    const blockerReleased = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    let blockerLocked!: () => void;
    const lockedByBlocker = new Promise<void>((resolve) => {
      blockerLocked = resolve;
    });
    const blocker = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM tokens WHERE token = ${own('rt-1')} FOR UPDATE`;
        blockerLocked();
        await blockerReleased;
      },
      { timeout: 20_000 },
    );
    const replace = (token: string) =>
      repo.replaceUserToken({
        userId: own('rt-owner'),
        token: own(token),
        expiresAt,
        type: TokenType.PASSWORD_RESET,
      });
    let replacements: Promise<unknown> | undefined;
    try {
      await lockedByBlocker;
      replacements = Promise.all([replace('rt-race-a'), replace('rt-race-b')]);

      let waitingOnLock = 0;
      for (let i = 0; i < 200 && waitingOnLock < 2; i++) {
        const [row] = await observer.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()
          AND application_name = ${applicationName}`;
        waitingOnLock = row.waiting;
        if (waitingOnLock < 2) await new Promise((r) => setTimeout(r, 10));
      }
      expect(waitingOnLock).toBe(2);
    } finally {
      releaseBlocker();
      await blocker;
      await replacements;
      await observer.$disconnect();
    }

    const live = await prisma.token.findMany({
      where: { userId: own('rt-owner'), type: TokenType.PASSWORD_RESET },
      select: { token: true },
    });
    expect(live).toHaveLength(1);
    expect([own('rt-race-a'), own('rt-race-b')]).toContain(live[0].token);
  });

  describe('a verification racing a resend for the same user', () => {
    let observer: PrismaClient;
    beforeEach(() => {
      observer = new PrismaClient({ datasources: { db: { url } } });
    });
    afterEach(() => observer.$disconnect());

    const lockWaiters = async (expected: number) => {
      let waiting = 0;
      for (let i = 0; i < 200 && waiting < expected; i++) {
        const [row] = await observer.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()
          AND application_name = ${applicationName}`;
        waiting = row.waiting;
        if (waiting < expected) await new Promise((r) => setTimeout(r, 10));
      }
      return waiting;
    };
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, opened };
    };
    const resend = () =>
      repo.replaceUserToken({
        userId: own('rt-owner'),
        token: own('rt-resent'),
        expiresAt,
        type: TokenType.VERIFICATION,
      });
    const liveVerificationCodes = async () =>
      (
        await prisma.token.findMany({
          where: { userId: own('rt-owner'), type: TokenType.VERIFICATION },
          select: { token: true },
        })
      ).map((t) => t.token);
    const isVerified = async () =>
      (
        await prisma.user.findUniqueOrThrow({
          where: { id: own('rt-owner') },
          select: { isEmailVerified: true },
        })
      ).isEmailVerified;
    const verificationId = async () =>
      (
        await prisma.token.findUniqueOrThrow({
          where: { token: own('rt-2') },
          select: { id: true },
        })
      ).id;

    it('completes both without a deadlock when the verification claims its code first', async () => {
      const id = await verificationId();
      const claimed = gate();
      const finish = gate();
      const verify = repo.transaction(async (tx) => {
        const consumed = await tx.consumeToken(id);
        claimed.open();
        await finish.opened;
        if (consumed) await tx.markEmailVerified(own('rt-owner'));
        return consumed;
      });
      let resent: Promise<unknown> | undefined;
      try {
        await claimed.opened;
        resent = resend();
        expect(await lockWaiters(1)).toBe(1);
      } finally {
        finish.open();
      }

      await expect(verify).resolves.toBe(true);
      await expect(resent).resolves.toMatchObject({ token: own('rt-resent') });
      expect(await liveVerificationCodes()).toEqual([own('rt-resent')]);
      expect(await isVerified()).toBe(true);
    });

    it('completes both without a deadlock when the resend locks the user first', async () => {
      const id = await verificationId();
      const locked = gate();
      const release = gate();
      const blocker = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM tokens WHERE id = ${id} FOR UPDATE`;
          locked.open();
          await release.opened;
        },
        { timeout: 20_000 },
      );
      let resent: Promise<unknown> | undefined;
      let verify: Promise<boolean> | undefined;
      try {
        await locked.opened;
        resent = resend();
        expect(await lockWaiters(1)).toBe(1);
        verify = repo.transaction(async (tx) => {
          const consumed = await tx.consumeToken(id);
          if (consumed) await tx.markEmailVerified(own('rt-owner'));
          return consumed;
        });
        expect(await lockWaiters(2)).toBe(2);
      } finally {
        release.open();
        await blocker;
      }

      await expect(resent).resolves.toMatchObject({ token: own('rt-resent') });
      await expect(verify).resolves.toBe(false);
      expect(await liveVerificationCodes()).toEqual([own('rt-resent')]);
      expect(await isVerified()).toBe(false);
    });
  });

  describe('wrong-guess counts on the code row', () => {
    const idOf = async (token: string) =>
      (
        await prisma.token.findUniqueOrThrow({
          where: { token: own(token) },
          select: { id: true },
        })
      ).id;
    const claimWithCap = (id: string) =>
      repo.transaction((tx) => tx.consumeToken(id, 5));

    it('adds one wrong guess to each listed code and returns the new counts', async () => {
      const first = await idOf('rt-1');
      const other = await idOf('rt-4');

      expect(await repo.recordTokenFailures([first, other])).toEqual(
        new Map([
          [first, 1],
          [other, 1],
        ]),
      );
      expect(await repo.recordTokenFailures([first])).toEqual(
        new Map([[first, 2]]),
      );
      expect(
        (
          await prisma.token.findUniqueOrThrow({
            where: { token: own('rt-3') },
            select: { failedAttempts: true },
          })
        ).failedAttempts,
      ).toBe(0);
    });

    it('returns no count for a code that is gone and records nothing for an empty list', async () => {
      const gone = await idOf('rt-1');
      await prisma.token.delete({ where: { id: gone } });

      expect(await repo.recordTokenFailures([gone])).toEqual(new Map());
      expect(await repo.recordTokenFailures([])).toEqual(new Map());
    });

    it('refuses to claim a code whose row reached the cap and keeps it, but claims one below the cap', async () => {
      const capped = await idOf('rt-1');
      const below = await idOf('rt-4');
      await prisma.token.update({
        where: { id: capped },
        data: { failedAttempts: 5 },
      });
      await prisma.token.update({
        where: { id: below },
        data: { failedAttempts: 4 },
      });

      await expect(claimWithCap(capped)).resolves.toBe(false);
      await expect(claimWithCap(below)).resolves.toBe(true);
      expect(await remaining()).toEqual([
        own('rt-1'),
        own('rt-2'),
        own('rt-3'),
      ]);
    });

    it('lets a fifth wrong guess that commits first stop a claim that was waiting on the code row', async () => {
      const id = await idOf('rt-1');
      await prisma.token.update({
        where: { id },
        data: { failedAttempts: 4 },
      });
      const observer = new PrismaClient({ datasources: { db: { url } } });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const lockedByGuess = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const guess = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`UPDATE tokens SET "failedAttempts" = "failedAttempts" + 1 WHERE id = ${id}`;
          locked();
          await released;
        },
        { timeout: 20_000 },
      );
      let claim: Promise<boolean> | undefined;
      try {
        await lockedByGuess;
        claim = claimWithCap(id);
        let waiting = 0;
        for (let i = 0; i < 200 && waiting < 1; i++) {
          const [row] = await observer.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND datname = current_database()
            AND application_name = ${applicationName}`;
          waiting = row.waiting;
          if (waiting < 1) await new Promise((r) => setTimeout(r, 10));
        }
        expect(waiting).toBe(1);
      } finally {
        release();
        await guess;
        await observer.$disconnect();
      }

      await expect(claim).resolves.toBe(false);
      expect(await remaining()).toContain(own('rt-1'));
    });
  });

  const claimAndWrite = (id: string, userId: string) =>
    repo.transaction(async (tx) => {
      const claimed = await tx.consumeToken(id);
      if (claimed) {
        await tx.updateUser(userId, { passwordHash: 'new' });
        await tx.deleteAllUserSessions(userId);
      }
      return claimed;
    });

  it('claims a token exactly once across concurrent transactions', async () => {
    const { id } = await prisma.token.findUniqueOrThrow({
      where: { token: own('rt-1') },
    });

    const results = await Promise.all([
      claimAndWrite(id, own('rt-owner')),
      claimAndWrite(id, own('rt-owner')),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect(await remaining()).toEqual([own('rt-2'), own('rt-3'), own('rt-4')]);
  });

  it('keeps a claimed token when the password write fails, so a retry can still use it', async () => {
    const { id } = await prisma.token.findUniqueOrThrow({
      where: { token: own('rt-1') },
    });
    let claimedBeforeFailure = false;

    await expect(
      repo.transaction(async (tx) => {
        claimedBeforeFailure = await tx.consumeToken(id);
        await tx.updateUser('no-such-user', { passwordHash: 'new' });
      }),
    ).rejects.toThrow();

    expect(claimedBeforeFailure).toBe(true);
    expect(await remaining()).toEqual([
      own('rt-1'),
      own('rt-2'),
      own('rt-3'),
      own('rt-4'),
    ]);
    await expect(claimAndWrite(id, own('rt-owner'))).resolves.toBe(true);
  });

  it('does not claim a token that expired before the transaction', async () => {
    const { id } = await prisma.token.update({
      where: { token: own('rt-1') },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    await expect(claimAndWrite(id, own('rt-owner'))).resolves.toBe(false);
    expect(await remaining()).toEqual([
      own('rt-1'),
      own('rt-2'),
      own('rt-3'),
      own('rt-4'),
    ]);
  });

  it('does not claim a token that expired while waiting for a claim that rolled back', async () => {
    const expiresAt = new Date(Date.now() + 1500);
    const { id } = await prisma.token.update({
      where: { token: own('rt-1') },
      data: { expiresAt },
    });
    const observer = new PrismaClient({ datasources: { db: { url } } });
    let firstClaimed!: (claimed: boolean) => void;
    let firstClaimFailed!: (error: unknown) => void;
    const claimedByFirst = new Promise<boolean>((resolve, reject) => {
      firstClaimed = resolve;
      firstClaimFailed = reject;
    });
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = repo
      .transaction(async (tx) => {
        try {
          firstClaimed(await tx.consumeToken(id));
        } catch (error) {
          firstClaimFailed(error);
          throw error;
        }
        await firstReleased;
        throw new Error('rolled back');
      })
      .then(
        () => 'committed',
        (error: Error) => {
          firstClaimFailed(error);
          return error.message;
        },
      );
    let second: Promise<boolean | Error> | undefined;
    try {
      expect(await claimedByFirst).toBe(true);
      second = claimAndWrite(id, own('rt-owner')).catch(
        (error: Error) => error,
      );

      let waitingOnLock = 0;
      for (let i = 0; i < 100 && waitingOnLock === 0; i++) {
        const [row] = await observer.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()
          AND application_name = ${applicationName}`;
        waitingOnLock = row.waiting;
        if (waitingOnLock === 0) await new Promise((r) => setTimeout(r, 10));
      }
      expect(waitingOnLock).toBe(1);
      expect(Date.now()).toBeLessThan(expiresAt.getTime());

      await new Promise((r) =>
        setTimeout(r, expiresAt.getTime() - Date.now() + 50),
      );
      releaseFirst();

      expect(await first).toBe('rolled back');
      expect(await second).toBe(false);
      expect(await remaining()).toEqual([
        own('rt-1'),
        own('rt-2'),
        own('rt-3'),
        own('rt-4'),
      ]);
    } finally {
      releaseFirst();
      await Promise.allSettled([first, second]);
      await observer.$disconnect();
    }
  }, 15_000);

  it('claims a verification token once across concurrent verifications and marks the email verified', async () => {
    const { id } = await prisma.token.findUniqueOrThrow({
      where: { token: own('rt-2') },
    });
    const verify = () =>
      repo.transaction(async (tx) => {
        if (!(await tx.consumeToken(id))) return false;
        await tx.markEmailVerified(own('rt-owner'));
        return true;
      });

    const results = await Promise.all([verify(), verify()]);

    expect(results.sort()).toEqual([false, true]);
    expect(await remaining()).toEqual([own('rt-1'), own('rt-3'), own('rt-4')]);
    const owner = await prisma.user.findUniqueOrThrow({
      where: { id: own('rt-owner') },
    });
    expect(owner.isEmailVerified).toBe(true);
    expect(owner.onboardingStatus).toBe('email_verified');
  });

  it('deletes a token that is already gone without failing', async () => {
    const { id } = await prisma.token.findUniqueOrThrow({
      where: { token: own('rt-1') },
    });
    await repo.deleteToken(id);

    await expect(repo.deleteToken(id)).resolves.toBeUndefined();
    expect(await remaining()).toEqual([own('rt-2'), own('rt-3'), own('rt-4')]);
  });

  describe('findUserByEmailIgnoringCase', () => {
    const variants = [
      {
        id: own('ci-newer'),
        email: `ci-case@${domain}`,
        createdAt: new Date(2026, 1, 2),
      },
      {
        id: own('ci-older'),
        email: `CI-Case@${domain}`,
        createdAt: new Date(2026, 1, 1),
      },
      {
        id: own('ci-mixed'),
        email: `Mixed.Only@${domain}`,
        createdAt: new Date(2026, 1, 1),
      },
      {
        id: own('ci-wild'),
        email: `ab@${domain}`,
        createdAt: new Date(2026, 1, 1),
      },
      {
        id: own('ci-dup-older'),
        email: `Dup-A@${domain}`,
        createdAt: new Date(2026, 1, 1),
      },
      {
        id: own('ci-dup-newer'),
        email: `DUP-a@${domain}`,
        createdAt: new Date(2026, 1, 2),
      },
    ];

    beforeEach(async () => {
      await prisma.user.deleteMany({
        where: { id: { in: variants.map((u) => u.id) } },
      });
      await prisma.user.createMany({
        data: variants.map((u) => ({ ...u, passwordHash: 'x' })),
      });
    });

    afterAll(async () => {
      await prisma.user.deleteMany({
        where: { id: { in: variants.map((u) => u.id) } },
      });
    });

    it('finds an account stored with mixed case from the lowercased email', async () => {
      expect(
        (await repo.findUserByEmailIgnoringCase(`mixed.only@${domain}`))?.id,
      ).toBe(own('ci-mixed'));
    });

    it('prefers the exact stored form when case-only duplicates exist', async () => {
      expect(
        (await repo.findUserByEmailIgnoringCase(`ci-case@${domain}`))?.id,
      ).toBe(own('ci-newer'));
    });

    it('prefers the exact form the caller sent over the lowercase form', async () => {
      expect(
        (await repo.findUserByEmailIgnoringCase(`CI-Case@${domain}`))?.id,
      ).toBe(own('ci-older'));
    });

    it('falls back to the lowercase form when no row matches the sent casing', async () => {
      expect(
        (await repo.findUserByEmailIgnoringCase(`Ci-CASE@${domain}`))?.id,
      ).toBe(own('ci-newer'));
    });

    it('picks the oldest case-only duplicate when neither the sent nor the lowercase form exists', async () => {
      expect(
        (
          await repo.findUserByEmailIgnoringCase(
            `dup-A@${domain.toUpperCase()}`,
          )
        )?.id,
      ).toBe(own('ci-dup-older'));
    });

    it.each(['a_', 'a%', '%'])(
      'treats %s in the local part literally instead of as a pattern',
      async (local) => {
        expect(
          await repo.findUserByEmailIgnoringCase(`${local}@${domain}`),
        ).toBeNull();
      },
    );
  });
});
