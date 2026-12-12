import { randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaAuthRepository } from './prisma-auth.repository';
import { PrismaAdminUserRepository } from '../../admin/repositories/prisma-admin-user.repository';
import {
  EmailAlreadyRegisteredError,
  TokenOwnerEmailChangedError,
} from './auth.repository.interface';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenType } from '../dto/auth.dto';

const url = process.env.RESET_TOKENS_SCRATCH_DATABASE_URL;
const d = url ? describe : describe.skip;
const run = randomBytes(8).toString('hex');
const own = (name: string) => `${name}.${run}`;
const domain = `rt${run}.test`;
const applicationName = `rt-reset-tokens-${run}`;

const repeatableReadUrl = () => {
  const rrUrl = new URL(url!);
  rrUrl.searchParams.set('application_name', applicationName);
  const existing = rrUrl.searchParams.get('options');
  rrUrl.searchParams.set(
    'options',
    [existing, '-c default_transaction_isolation=repeatable\\ read']
      .filter(Boolean)
      .join(' '),
  );
  return rrUrl;
};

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
    const poolLimit = runUrl.searchParams.get('connection_limit');
    if (poolLimit !== null && Number(poolLimit) < 3) {
      throw new Error(
        'RESET_TOKENS_SCRATCH_DATABASE_URL needs connection_limit of at least 3 for the race tests',
      );
    }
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

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(async () => {
    if (!prisma) return;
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
    let racing: Promise<unknown>[] = [];
    try {
      await Promise.race([lockedByBlocker, blocker]);
      racing = [replace('rt-race-a'), replace('rt-race-b')];
      racing.forEach((writer) => void writer.catch(() => undefined));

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
      await Promise.allSettled([blocker, ...racing]);
      await observer.$disconnect();
    }
    await blocker;
    await Promise.all(racing);

    const live = await prisma.token.findMany({
      where: { userId: own('rt-owner'), type: TokenType.PASSWORD_RESET },
      select: { token: true },
    });
    expect(live).toHaveLength(1);
    expect([own('rt-race-a'), own('rt-race-b')]).toContain(live[0].token);
  });

  it('leaves exactly one code when two first-time replacements race on a database that defaults to repeatable read', async () => {
    const userId = own('rt-other');
    await prisma.token.deleteMany({ where: { userId } });
    const rrUrl = repeatableReadUrl();
    const rrClient = new PrismaClient({
      datasources: { db: { url: String(rrUrl) } },
    });
    const rrRepo = new PrismaAuthRepository(
      rrClient as unknown as PrismaService,
    );
    const observer = new PrismaClient({ datasources: { db: { url } } });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const userLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let blocker: Promise<unknown> | undefined;
    let racing: Promise<unknown>[] = [];
    try {
      const [isolation] = await rrClient.$queryRaw<
        { default_transaction_isolation: string }[]
      >`SHOW default_transaction_isolation`;
      expect(isolation.default_transaction_isolation).toBe('repeatable read');
      blocker = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
          locked();
          await released;
        },
        { timeout: 20_000 },
      );
      blocker.catch(() => undefined);
      await Promise.race([userLocked, blocker]);
      racing = ['rt-first-a', 'rt-first-b'].map((token) =>
        rrRepo.replaceUserToken({
          userId,
          token: own(token),
          expiresAt,
          type: TokenType.PASSWORD_RESET,
        }),
      );
      racing.forEach((writer) => void writer.catch(() => undefined));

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
      release();
      await Promise.allSettled([blocker, ...racing]);
      try {
        await observer.$disconnect();
      } finally {
        await rrClient.$disconnect();
      }
    }
    await Promise.all(racing);

    expect(
      await prisma.token.count({
        where: { userId, type: TokenType.PASSWORD_RESET },
      }),
    ).toBe(1);
  });

  describe('a verification racing a resend for the same user', () => {
    let observer: PrismaClient;
    beforeEach(() => {
      observer = new PrismaClient({ datasources: { db: { url } } });
    });
    afterEach(() => observer?.$disconnect());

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
        await Promise.race([claimed.opened, verify]);
        resent = resend();
        resent.catch(() => undefined);
        expect(await lockWaiters(1)).toBe(1);
      } finally {
        finish.open();
        await Promise.allSettled([verify, resent]);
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
        await Promise.race([locked.opened, blocker]);
        resent = resend();
        resent.catch(() => undefined);
        expect(await lockWaiters(1)).toBe(1);
        verify = repo.transaction(async (tx) => {
          const consumed = await tx.consumeToken(id);
          if (consumed) await tx.markEmailVerified(own('rt-owner'));
          return consumed;
        });
        verify.catch(() => undefined);
        expect(await lockWaiters(2)).toBe(2);
      } finally {
        release.open();
        await Promise.allSettled([blocker, resent, verify]);
      }
      await blocker;

      await expect(resent).resolves.toMatchObject({ token: own('rt-resent') });
      await expect(verify).resolves.toBe(false);
      expect(await liveVerificationCodes()).toEqual([own('rt-resent')]);
      expect(await isVerified()).toBe(false);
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

    const claims = [
      claimAndWrite(id, own('rt-owner')),
      claimAndWrite(id, own('rt-owner')),
    ];
    await Promise.allSettled(claims);
    const results = await Promise.all(claims);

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
    jest.useFakeTimers({
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    const expiresAt = new Date(Date.now() + 60_000);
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

      jest.setSystemTime(expiresAt.getTime() + 1000);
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

    const verifications = [verify(), verify()];
    await Promise.allSettled(verifications);
    const results = await Promise.all(verifications);

    expect(results.sort()).toEqual([false, true]);
    expect(await remaining()).toEqual([own('rt-1'), own('rt-3'), own('rt-4')]);
    const owner = await prisma.user.findUniqueOrThrow({
      where: { id: own('rt-owner') },
    });
    expect(owner.isEmailVerified).toBe(true);
    expect(owner.onboardingStatus).toBe('email_verified');
  });

  it('keeps two overlapping verifications on the invalid-token path on a database that defaults to repeatable read', async () => {
    const rrUrl = repeatableReadUrl();
    const rrClient = new PrismaClient({
      datasources: { db: { url: String(rrUrl) } },
    });
    const rrRepo = new PrismaAuthRepository(
      rrClient as unknown as PrismaService,
    );
    const observer = new PrismaClient({ datasources: { db: { url } } });
    const { id } = await prisma.token.findUniqueOrThrow({
      where: { token: own('rt-2') },
    });
    const verify = () =>
      rrRepo.transaction(async (tx) => {
        if (!(await tx.consumeToken(id))) return false;
        await tx.markEmailVerified(own('rt-owner'));
        return true;
      });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const tokenLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let blocker: Promise<unknown> | undefined;
    let verifications: Promise<boolean>[] = [];
    try {
      const [isolation] = await rrClient.$queryRaw<
        { default_transaction_isolation: string }[]
      >`SHOW default_transaction_isolation`;
      expect(isolation.default_transaction_isolation).toBe('repeatable read');
      blocker = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM tokens WHERE id = ${id} FOR UPDATE`;
          locked();
          await released;
        },
        { timeout: 20_000 },
      );
      blocker.catch(() => undefined);
      await Promise.race([tokenLocked, blocker]);
      verifications = [verify(), verify()];
      verifications.forEach((attempt) => void attempt.catch(() => undefined));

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
      release();
      await Promise.allSettled([blocker, ...verifications]);
      try {
        await observer.$disconnect();
      } finally {
        await rrClient.$disconnect();
      }
    }

    const results = await Promise.all(verifications);
    expect(results.sort()).toEqual([false, true]);
  });

  it.each([
    ['account_created', 'email_verified'],
    ['email_verified', 'email_verified'],
    ['profile_setup', 'profile_setup'],
    ['pin_setup', 'pin_setup'],
  ] as const)(
    'verifying the email of an account at %s leaves it at %s',
    async (before, after) => {
      await prisma.user.update({
        where: { id: own('rt-owner') },
        data: { onboardingStatus: before },
      });

      await repo.transaction((tx) => tx.markEmailVerified(own('rt-owner')));

      expect(
        await prisma.user.findUniqueOrThrow({
          where: { id: own('rt-owner') },
          select: { isEmailVerified: true, onboardingStatus: true },
        }),
      ).toEqual({ isEmailVerified: true, onboardingStatus: after });
    },
  );

  it('deletes a token that is already gone without failing', async () => {
    const { id } = await prisma.token.findUniqueOrThrow({
      where: { token: own('rt-1') },
    });
    await repo.deleteToken(id);

    await expect(repo.deleteToken(id)).resolves.toBeUndefined();
    expect(await remaining()).toEqual([own('rt-2'), own('rt-3'), own('rt-4')]);
  });

  describe('linking a provider by verified email', () => {
    const account = () =>
      prisma.user.findUniqueOrThrow({
        where: { id: own('rt-owner') },
        select: { googleId: true, appleId: true, isEmailVerified: true },
      });

    it.each([
      [
        'google',
        (id: string, sub: string) =>
          repo.linkGoogleAccountIfUnset(id, sub, {
            verifiedEmail: `rt-owner@${domain}`,
            replacementPasswordHash: 'replacement-hash',
          }),
      ],
      [
        'apple',
        (id: string, sub: string) =>
          repo.linkAppleAccountIfUnset(id, sub, {
            verifiedEmail: `rt-owner@${domain}`,
            replacementPasswordHash: 'replacement-hash',
          }),
      ],
    ] as const)(
      'sets the %s subject and email verification in one write',
      async (provider, link) => {
        await expect(
          link(own('rt-owner'), own(`${provider}-sub`)),
        ).resolves.toEqual({
          count: 1,
          parentsWithClearedKidVoices: [],
          retiredVoiceIds: [],
        });

        expect(await account()).toEqual({
          googleId: provider === 'google' ? own('google-sub') : null,
          appleId: provider === 'apple' ? own('apple-sub') : null,
          isEmailVerified: true,
        });
      },
    );

    it.each([
      [
        'google',
        'googleId',
        (id: string, sub: string) =>
          repo.linkGoogleAccountIfUnset(id, sub, {
            verifiedEmail: `rt-owner@${domain}`,
            replacementPasswordHash: 'replacement-hash',
          }),
      ],
      [
        'apple',
        'appleId',
        (id: string, sub: string) =>
          repo.linkAppleAccountIfUnset(id, sub, {
            verifiedEmail: `rt-owner@${domain}`,
            replacementPasswordHash: 'replacement-hash',
          }),
      ],
    ] as const)(
      'applies neither the %s subject nor verification when the subject belongs to another account',
      async (provider, field, link) => {
        await prisma.user.update({
          where: { id: own('rt-other') },
          data: { [field]: own(`${provider}-taken`) },
        });

        await expect(
          link(own('rt-owner'), own(`${provider}-taken`)),
        ).rejects.toMatchObject({ code: 'P2002' });

        expect(await account()).toEqual({
          googleId: null,
          appleId: null,
          isEmailVerified: false,
        });
      },
    );
  });

  it.each([
    [
      'google',
      (id: string, email: string) =>
        repo.linkGoogleAccountIfUnset(id, own('google-late'), {
          verifiedEmail: email,
          replacementPasswordHash: 'replacement-hash',
        }),
    ],
    [
      'apple',
      (id: string, email: string) =>
        repo.linkAppleAccountIfUnset(id, own('apple-late'), {
          verifiedEmail: email,
          replacementPasswordHash: 'replacement-hash',
        }),
    ],
  ] as const)(
    'links %s only while the account email still matches the verified provider email in any casing',
    async (provider, link) => {
      await prisma.user.update({
        where: { id: own('rt-owner') },
        data: { email: `changed@${domain}` },
      });

      await expect(
        link(own('rt-owner'), `rt-owner@${domain}`),
      ).resolves.toEqual({ count: 0 });
      expect(
        await prisma.user.findUniqueOrThrow({
          where: { id: own('rt-owner') },
          select: { googleId: true, appleId: true, isEmailVerified: true },
        }),
      ).toEqual({ googleId: null, appleId: null, isEmailVerified: false });

      await prisma.user.update({
        where: { id: own('rt-owner') },
        data: { email: `RT-Owner@${domain}` },
      });
      await expect(
        link(own('rt-owner'), `rt-owner@${domain}`),
      ).resolves.toEqual({
        count: 1,
        parentsWithClearedKidVoices: [],
        retiredVoiceIds: [],
      });
      expect(
        await prisma.user.findUniqueOrThrow({
          where: { id: own('rt-owner') },
          select: { googleId: true, appleId: true, isEmailVerified: true },
        }),
      ).toEqual({
        googleId: provider === 'google' ? own('google-late') : null,
        appleId: provider === 'apple' ? own('apple-late') : null,
        isEmailVerified: true,
      });
    },
  );

  describe('creating accounts whose emails differ only in casing', () => {
    const racers = [`Race.Case@${domain}`, `race.case@${domain}`];
    const cleanup = () =>
      prisma?.user.deleteMany({
        where: { email: { in: racers } },
      });
    beforeEach(cleanup);
    afterEach(cleanup);

    it('creates exactly one account when two registrations race', async () => {
      const created = racers.map((email) =>
        repo.createUser({
          name: 'racer',
          email,
          passwordHash: 'x',
          role: 'parent',
        }),
      );

      const outcomes = await Promise.allSettled(created);

      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect(
        outcomes
          .filter((o): o is PromiseRejectedResult => o.status === 'rejected')
          .map((o) => o.reason as unknown),
      ).toEqual([expect.any(EmailAlreadyRegisteredError)]);
      expect(
        await prisma.user.count({ where: { email: { in: racers } } }),
      ).toBe(1);
    });

    it('creates exactly one account when registrations race on a database that defaults to repeatable read', async () => {
      const rrUrl = repeatableReadUrl();
      const rrClient = new PrismaClient({
        datasources: { db: { url: String(rrUrl) } },
      });
      const rrRepo = new PrismaAuthRepository(
        rrClient as unknown as PrismaService,
      );
      const observer = new PrismaClient({ datasources: { db: { url } } });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const identityLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let blocker: Promise<unknown> | undefined;
      let racing: Promise<unknown>[] = [];
      try {
        blocker = prisma.$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(lower(${racers[0]})))`;
            locked();
            await released;
          },
          { timeout: 20_000 },
        );
        blocker.catch(() => undefined);
        await Promise.race([identityLocked, blocker]);
        racing = racers.map((email) =>
          rrRepo.createUser({
            name: 'racer',
            email,
            passwordHash: 'x',
            role: 'parent',
          }),
        );
        racing.forEach((writer) => void writer.catch(() => undefined));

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
        release();
        await Promise.allSettled([blocker, ...racing]);
        try {
          await observer.$disconnect();
        } finally {
          await rrClient.$disconnect();
        }
      }
      const outcomes = await Promise.allSettled(racing);

      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect(
        outcomes
          .filter((o): o is PromiseRejectedResult => o.status === 'rejected')
          .map((o) => o.reason as unknown),
      ).toEqual([expect.any(EmailAlreadyRegisteredError)]);
      expect(
        await prisma.user.count({ where: { email: { in: racers } } }),
      ).toBe(1);
    });

    it('refuses an admin email change to an address another account holds in another casing, and allows a casing-only change', async () => {
      const admins = new PrismaAdminUserRepository(
        prisma as unknown as PrismaService,
      );
      const older = await repo.createUser({
        name: 'older',
        email: racers[0],
        passwordHash: 'x',
        role: 'parent',
      });
      const legacy = await prisma.user.create({
        data: { name: 'legacy', email: racers[1], passwordHash: 'x' },
      });

      await expect(
        admins.updateUserFields(older.id, { email: racers[1] }),
      ).rejects.toBeInstanceOf(EmailAlreadyRegisteredError);
      await prisma.user.delete({ where: { id: legacy.id } });
      await expect(
        admins.updateUserFields(older.id, { email: racers[1] }),
      ).resolves.toEqual(expect.objectContaining({ email: racers[1] }));
    });

    it('lets admin creation find and refuse an email that exists in another casing', async () => {
      const admins = new PrismaAdminUserRepository(
        prisma as unknown as PrismaService,
      );
      await repo.createUser({
        name: 'first',
        email: racers[0],
        passwordHash: 'x',
        role: 'parent',
      });

      expect((await admins.findByEmail(racers[1]))?.email).toBe(racers[0]);
      await expect(
        admins.createAdmin({ email: racers[1], passwordHash: 'x', name: 'a' }),
      ).rejects.toBeInstanceOf(EmailAlreadyRegisteredError);
      expect(
        await prisma.user.count({ where: { email: { in: racers } } }),
      ).toBe(1);
    });

    it('refuses an account whose email matches an existing one in another casing', async () => {
      await repo.createUser({
        name: 'first',
        email: racers[0],
        passwordHash: 'x',
        role: 'parent',
      });

      await expect(
        repo.createUser({
          name: 'second',
          email: racers[1],
          passwordHash: 'x',
          role: 'parent',
        }),
      ).rejects.toBeInstanceOf(EmailAlreadyRegisteredError);
    });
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
      await prisma?.user.deleteMany({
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

    it.each([
      [`CI-Case@${domain}`, 'ci-older'],
      [`Ci-CASE@${domain}`, 'ci-newer'],
    ])(
      'finds reset codes only for the account issuance selects for %s',
      async (email, selected) => {
        await prisma.token.createMany({
          data: ['ci-newer', 'ci-older'].map((name) => ({
            userId: own(name),
            token: own(`code-${name}`),
            type: TokenType.PASSWORD_RESET,
            expiresAt,
          })),
        });

        expect(await found(email)).toEqual([own(`code-${selected}`)]);
      },
    );

    it.each([
      [`mixed.only@${domain}`, 'ci-mixed'],
      [`CI-Case@${domain}`, 'ci-older'],
      [`ci-case@${domain}`, 'ci-newer'],
      [`dup-a@${domain}`, 'ci-dup-older'],
    ])(
      'signs in %s to the same account password reset selects',
      async (email, selected) => {
        const found = await repo.findUserByEmailWithRelations(email);

        expect(found?.id).toBe(own(selected));
        expect(found?.id).toBe(
          (await repo.findUserByEmailIgnoringCase(email))?.id,
        );
        expect(found?._count).toEqual({ kids: 0 });
      },
    );

    it.each(['a_', 'a%', '%'])(
      'treats %s in the local part literally instead of as a pattern',
      async (local) => {
        expect(
          await repo.findUserByEmailIgnoringCase(`${local}@${domain}`),
        ).toBeNull();
      },
    );
  });

  describe('codes are bound to the address they were sent to', () => {
    const moved = () => `rt-moved@${domain}`;
    const admins = () =>
      new PrismaAdminUserRepository(prisma as unknown as PrismaService);
    const codesOf = async (userId: string) =>
      (
        await prisma.token.findMany({
          where: { userId },
          select: { token: true },
          orderBy: { token: 'asc' },
        })
      ).map((t) => t.token);
    const idOf = async (token: string) =>
      (await prisma.token.findUniqueOrThrow({ where: { token } })).id;

    it('discards the verification and reset codes of an account whose email an admin changes to another address', async () => {
      await admins().updateUserFields(own('rt-owner'), { email: moved() });

      expect(await codesOf(own('rt-owner'))).toEqual([]);
      expect(await remaining()).toEqual([own('rt-3'), own('rt-4')]);
    });

    it('discards the codes when the change arrives as an object-valued email update', async () => {
      await admins().updateUserFields(own('rt-owner'), {
        email: { set: moved() },
      });

      expect(await codesOf(own('rt-owner'))).toEqual([]);
    });

    it('still refuses an object-valued email update to an address another account holds', async () => {
      await expect(
        admins().updateUserFields(own('rt-owner'), {
          email: { set: `RT-OTHER@${domain}` },
        }),
      ).rejects.toBeInstanceOf(EmailAlreadyRegisteredError);

      expect(await codesOf(own('rt-owner'))).toEqual([
        own('rt-1'),
        own('rt-2'),
      ]);
    });

    it('keeps the codes when only the casing of the email changes', async () => {
      await admins().updateUserFields(own('rt-owner'), {
        email: `rt-owner@${domain}`,
      });

      expect(await codesOf(own('rt-owner'))).toEqual([
        own('rt-1'),
        own('rt-2'),
      ]);
    });

    it('keeps the codes when an admin edit does not touch the email', async () => {
      await admins().updateUserFields(own('rt-owner'), { name: 'renamed' });

      expect(await codesOf(own('rt-owner'))).toEqual([
        own('rt-1'),
        own('rt-2'),
      ]);
    });

    it('does not claim a code once the owner holds a different email, and keeps the code', async () => {
      const id = await idOf(own('rt-1'));
      await prisma.user.update({
        where: { id: own('rt-owner') },
        data: { email: moved() },
      });

      const claimed = await repo.transaction((tx) =>
        tx.consumeToken(id, `rt-owner@${domain}`),
      );

      expect(claimed).toBe(false);
      expect(await codesOf(own('rt-owner'))).toContain(own('rt-1'));
    });

    it('claims a code when the owner email matches in another casing', async () => {
      const id = await idOf(own('rt-1'));

      const claimed = await repo.transaction((tx) =>
        tx.consumeToken(id, `RT-OWNER@${domain}`),
      );

      expect(claimed).toBe(true);
      expect(await codesOf(own('rt-owner'))).toEqual([own('rt-2')]);
    });

    it('stores no new code when the owner no longer holds the email it was issued for, and keeps the old ones', async () => {
      await prisma.user.update({
        where: { id: own('rt-owner') },
        data: { email: moved() },
      });

      await expect(
        repo.replaceUserToken({
          userId: own('rt-owner'),
          token: own('rt-new'),
          expiresAt,
          type: TokenType.PASSWORD_RESET,
          expectedEmail: `rt-owner@${domain}`,
        }),
      ).rejects.toBeInstanceOf(TokenOwnerEmailChangedError);

      expect(await codesOf(own('rt-owner'))).toEqual([
        own('rt-1'),
        own('rt-2'),
      ]);
    });

    it('stores the new code when the owner still holds the email in another casing', async () => {
      await repo.replaceUserToken({
        userId: own('rt-owner'),
        token: own('rt-new'),
        expiresAt,
        type: TokenType.PASSWORD_RESET,
        expectedEmail: `RT-OWNER@${domain}`,
      });

      expect(await codesOf(own('rt-owner'))).toEqual([
        own('rt-2'),
        own('rt-new'),
      ]);
    });

    it('completes both without a deadlock when an admin email change races a claim of the same code', async () => {
      const id = await idOf(own('rt-1'));

      const racing = [
        admins().updateUserFields(own('rt-owner'), { email: moved() }),
        repo.transaction((tx) => tx.consumeToken(id, `rt-owner@${domain}`)),
      ] as const;
      let outcomes: Awaited<(typeof racing)[number]>[] = [];
      try {
        outcomes = await Promise.all(racing);
      } finally {
        await Promise.allSettled(racing);
      }

      expect(outcomes[0]).toEqual(expect.objectContaining({ email: moved() }));
      expect(await codesOf(own('rt-owner'))).toEqual([]);
    });
  });
});
