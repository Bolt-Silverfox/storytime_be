import { randomBytes } from 'crypto';
import { Test } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationService } from '@/notification/notification.service';
import { USER_REPOSITORY } from '../repositories';
import { PrismaUserRepository } from '../repositories/prisma-user.repository';
import { UserService } from '../user.service';
import { UserPinService } from './user-pin.service';
import { hashPin, verifyPinHash } from '../utils/pin.util';

const databaseUrl = process.env.DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;
const run = randomBytes(8).toString('hex');

jest.setTimeout(30_000);

const MIN_CONNECTIONS = 3;

const clientNamed = (applicationName: string, options?: string) => {
  const url = new URL(databaseUrl!);
  url.searchParams.set('application_name', applicationName);
  if (options) url.searchParams.set('options', options);
  const poolLimit = url.searchParams.get('connection_limit');
  if (poolLimit !== null && Number(poolLimit) < MIN_CONNECTIONS) {
    url.searchParams.set('connection_limit', String(MIN_CONNECTIONS));
  }
  return new PrismaClient({ datasources: { db: { url: String(url) } } });
};

const lockWaitersBehind = async (
  observer: PrismaClient,
  applicationName: string,
  holderPid: number,
  expected: number,
) => {
  let waiting = 0;
  for (let i = 0; i < 200 && waiting < expected; i++) {
    const [row] = await observer.$queryRaw<
      { waiting: number; behindHolder: boolean }[]
    >`
      SELECT count(*)::int AS waiting,
        coalesce(bool_or(${holderPid}::int = ANY(pg_blocking_pids(pid))), false)
          AS "behindHolder"
      FROM pg_stat_activity
      WHERE application_name = ${applicationName}
        AND wait_event_type = 'Lock'`;
    waiting = row.behindHolder ? row.waiting : 0;
    if (waiting < expected) await new Promise((r) => setTimeout(r, 10));
  }
  return waiting;
};

const holdUserRowLock = async (client: PrismaClient, userId: string) => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let lockHeld!: (pid: number) => void;
  const locked = new Promise<number>((resolve) => (lockHeld = resolve));
  const holder = client.$transaction(
    async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      lockHeld(pid);
      await released;
    },
    { timeout: 20_000 },
  );
  const settled = holder.then(
    () => undefined,
    (error: unknown) => new Error('lock holder failed', { cause: error }),
  );
  const holderPid = await Promise.race([
    locked,
    settled.then((error) => {
      throw error ?? new Error('lock holder ended before taking the lock');
    }),
  ]);
  return {
    holderPid,
    release: async () => {
      release();
      const error = await settled;
      if (error) throw error;
    },
  };
};

type PinResetFlows = Pick<
  UserPinService,
  'requestPinResetOtp' | 'validatePinResetOtp' | 'resetPinWithOtp'
>;

describeDb.each([
  ['UserService', UserService],
  ['UserPinService', UserPinService],
] as const)('PIN reset OTP via %s (real Postgres)', (_name, flowClass) => {
  const applicationName = `pinotp-${run}-${_name}`;
  let prisma: PrismaClient;
  let observer: PrismaClient;
  const tag = `pinotp_${run}_${_name}`;
  let n = 0;
  let flows: PinResetFlows;
  let startingPinHash: string;
  const sentOtps = new Map<string, string>();

  beforeAll(async () => {
    prisma = clientNamed(applicationName);
    observer = clientNamed(`${applicationName}-observer`);
    startingPinHash = await hashPin('111111');
    const moduleRef = await Test.createTestingModule({
      providers: [
        UserService,
        UserPinService,
        { provide: PrismaService, useValue: prisma },
        { provide: USER_REPOSITORY, useClass: PrismaUserRepository },
        {
          provide: NotificationService,
          useValue: {
            sendNotification: (_type: string, data: Record<string, string>) => {
              sentOtps.set(data.email, data.otp);
              return Promise.resolve({ success: true });
            },
          },
        },
      ],
    }).compile();
    flows = moduleRef.get<PinResetFlows>(flowClass);
  });

  afterAll(async () => {
    try {
      await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
    } finally {
      await Promise.all([prisma?.$disconnect(), observer?.$disconnect()]);
    }
  });

  const makeUser = async () =>
    prisma.user.create({
      data: {
        email: `${tag}_${n++}@example.com`,
        passwordHash: 'x',
        pinHash: startingPinHash,
      },
    });

  const issue = async (user: { id: string; email: string }) => {
    sentOtps.delete(user.email);
    await flows.requestPinResetOtp(user.id);
    const otp = sentOtps.get(user.email);
    if (otp === undefined) throw new Error('no code was emailed');
    return otp;
  };

  const wrongOtp = (otp: string) =>
    String((Number(otp) + 1) % 1_000_000).padStart(6, '0');

  const currentPinHash = async (userId: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).pinHash!;

  it('resets the PIN with the emailed code and consumes it', async () => {
    const user = await makeUser();
    const otp = await issue(user);

    await expect(
      flows.resetPinWithOtp(user.id, otp, '222222'),
    ).resolves.toMatchObject({ success: true });

    expect(await verifyPinHash('222222', await currentPinHash(user.id))).toBe(
      true,
    );
    expect(
      await prisma.token.count({
        where: { userId: user.id, type: 'pin_reset' },
      }),
    ).toBe(0);
  });

  it('lets only one of two concurrent resets with the same code succeed', async () => {
    const user = await makeUser();
    const otp = await issue(user);

    const results = await Promise.allSettled([
      flows.resetPinWithOtp(user.id, otp, '333333'),
      flows.resetPinWithOtp(user.id, otp, '444444'),
    ]);

    const winners = results.flatMap((r, i) =>
      r.status === 'fulfilled' ? [i] : [],
    );
    const losers = results.flatMap((r) =>
      r.status === 'rejected' ? [r.reason as Error] : [],
    );
    expect(winners).toHaveLength(1);
    expect(losers[0].message).toBe('Invalid OTP');
    const winningPin = winners[0] === 0 ? '333333' : '444444';
    expect(await verifyPinHash(winningPin, await currentPinHash(user.id))).toBe(
      true,
    );
  });

  it('rejects a code that expires while the claim waits for the row lock', async () => {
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
    try {
      await expectExpiryWhileQueued();
    } finally {
      jest.useRealTimers();
    }
  });

  const expectExpiryWhileQueued = async () => {
    const user = await makeUser();
    const otp = await issue(user);
    const expiresAt = Date.now() + 60_000;
    await prisma.token.updateMany({
      where: { userId: user.id, type: 'pin_reset' },
      data: { expiresAt: new Date(expiresAt) },
    });

    const lock = await holdUserRowLock(prisma, user.id);
    let outcome: Promise<unknown> | undefined;
    try {
      outcome = flows.resetPinWithOtp(user.id, otp, '555555').then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(
        await lockWaitersBehind(observer, applicationName, lock.holderPid, 1),
      ).toBe(1);
      expect(Date.now()).toBeLessThan(expiresAt);

      jest.setSystemTime(expiresAt + 1_000);
      await lock.release();

      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        'OTP has expired. Please request a new one.',
      );
      expect(await verifyPinHash('111111', await currentPinHash(user.id))).toBe(
        true,
      );
    } finally {
      await lock.release().catch(() => undefined);
      await outcome;
    }
  };

  it('refuses the right code after five wrong guesses', async () => {
    const user = await makeUser();
    const otp = await issue(user);

    for (let i = 0; i < 5; i++) {
      await expect(
        flows.validatePinResetOtp(user.id, wrongOtp(otp)),
      ).rejects.toThrow('Invalid OTP');
    }

    await expect(flows.resetPinWithOtp(user.id, otp, '666666')).rejects.toThrow(
      'Invalid OTP',
    );
    expect(await verifyPinHash('111111', await currentPinHash(user.id))).toBe(
      true,
    );
  });

  it('does not charge a guess when the right code is presented', async () => {
    const user = await makeUser();
    const otp = await issue(user);

    for (let i = 0; i < 4; i++) {
      await expect(
        flows.validatePinResetOtp(user.id, wrongOtp(otp)),
      ).rejects.toThrow('Invalid OTP');
    }
    for (let i = 0; i < 3; i++) {
      await expect(
        flows.validatePinResetOtp(user.id, otp),
      ).resolves.toMatchObject({ success: true });
    }

    await expect(
      flows.resetPinWithOtp(user.id, otp, '777777'),
    ).resolves.toMatchObject({ success: true });
  });

  it('keeps the guess budget when a new code is requested', async () => {
    const user = await makeUser();
    const otp = await issue(user);
    for (let i = 0; i < 5; i++) {
      await expect(
        flows.validatePinResetOtp(user.id, wrongOtp(otp)),
      ).rejects.toThrow('Invalid OTP');
    }

    await expect(flows.requestPinResetOtp(user.id)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('carries wrong guesses over to a newly issued code', async () => {
    const user = await makeUser();
    const firstOtp = await issue(user);
    for (let i = 0; i < 4; i++) {
      await expect(
        flows.validatePinResetOtp(user.id, wrongOtp(firstOtp)),
      ).rejects.toThrow('Invalid OTP');
    }

    const secondOtp = await issue(user);
    await expect(
      flows.validatePinResetOtp(user.id, wrongOtp(secondOtp)),
    ).rejects.toThrow('Invalid OTP');

    await expect(
      flows.resetPinWithOtp(user.id, secondOtp, '999999'),
    ).rejects.toThrow('Invalid OTP');
    expect(await verifyPinHash('111111', await currentPinHash(user.id))).toBe(
      true,
    );
  });

  it("leaves another user's code alone when charging a wrong guess", async () => {
    const victim = await makeUser();
    const other = await makeUser();
    const victimOtp = await issue(victim);
    const otherOtp = await issue(other);

    for (let i = 0; i < 5; i++) {
      await expect(
        flows.validatePinResetOtp(other.id, wrongOtp(otherOtp)),
      ).rejects.toThrow('Invalid OTP');
    }

    await expect(
      flows.resetPinWithOtp(victim.id, victimOtp, '888888'),
    ).resolves.toMatchObject({ success: true });
  });

  it('lets two users hold the same code at the same time', async () => {
    const first = await makeUser();
    const second = await makeUser();
    const crypto = jest.requireActual<typeof import('crypto')>('crypto');
    const randomIntSpy = jest
      .spyOn(crypto, 'randomInt')
      .mockImplementation(() => 123456);
    try {
      await issue(first);
      await issue(second);
    } finally {
      randomIntSpy.mockRestore();
    }

    expect(sentOtps.get(first.email)).toBe('123456');
    expect(sentOtps.get(second.email)).toBe('123456');
    await expect(
      flows.validatePinResetOtp(first.id, '123456'),
    ).resolves.toMatchObject({ success: true });
    await expect(
      flows.validatePinResetOtp(second.id, '123456'),
    ).resolves.toMatchObject({ success: true });
  });
});

describeDb(
  'PIN reset tokens on a database that defaults to repeatable read',
  () => {
    const applicationName = `pinotp-rr-${run}`;
    let rrClient: PrismaClient;
    let prisma: PrismaClient;
    let observer: PrismaClient;
    let repo: PrismaUserRepository;
    const tag = `pinotp_rr_${run}`;
    let n = 0;

    beforeAll(() => {
      rrClient = clientNamed(
        applicationName,
        '-c default_transaction_isolation=repeatable\\ read',
      );
      prisma = clientNamed(`${applicationName}-setup`);
      observer = clientNamed(`${applicationName}-observer`);
      repo = new PrismaUserRepository(rrClient as unknown as PrismaService);
    });

    afterAll(async () => {
      try {
        await prisma.user.deleteMany({
          where: { email: { startsWith: tag } },
        });
      } finally {
        await Promise.all([
          prisma?.$disconnect(),
          rrClient?.$disconnect(),
          observer?.$disconnect(),
        ]);
      }
    });

    const makeUser = () =>
      prisma.user.create({
        data: { email: `${tag}_${n++}@example.com`, passwordHash: 'x' },
      });

    const issueToken = (userId: string, hashedToken: string) =>
      repo.issuePinResetToken({
        userId,
        hashedToken,
        expiresAt: new Date(Date.now() + 60_000),
        maxFailedAttempts: 5,
      });

    const raceBehindRowLock = async <T>(
      userId: string,
      contenders: () => Promise<T>[],
    ) => {
      const lock = await holdUserRowLock(prisma, userId);
      let racing: Promise<T>[] = [];
      let released: Promise<void> | undefined;
      try {
        racing = contenders();
        racing.forEach((p) => void p.catch(() => undefined));
        expect(
          await lockWaitersBehind(observer, applicationName, lock.holderPid, 2),
        ).toBe(2);
      } finally {
        released = lock.release();
        await Promise.allSettled([released, ...racing]);
      }
      await released;
      return Promise.allSettled(racing);
    };

    it('uses the repeatable read default for its own transactions', async () => {
      const [row] = await rrClient.$queryRaw<
        { default_transaction_isolation: string }[]
      >`SHOW default_transaction_isolation`;
      expect(row.default_transaction_isolation).toBe('repeatable read');
    });

    it('charges both of two concurrent wrong guesses', async () => {
      const user = await makeUser();
      expect(await issueToken(user.id, `${tag}_live_${n}`)).toBe('issued');

      const results = await raceBehindRowLock(user.id, () =>
        [0, 1].map(() =>
          repo.redeemPinResetToken({
            userId: user.id,
            hashedToken: `${tag}_wrong`,
            maxFailedAttempts: 5,
          }),
        ),
      );

      expect(results).toEqual([
        { status: 'fulfilled', value: 'invalid' },
        { status: 'fulfilled', value: 'invalid' },
      ]);
      const [token] = await prisma.token.findMany({
        where: { userId: user.id, type: 'pin_reset' },
      });
      expect(token.failedAttempts).toBe(2);
    });

    it('leaves exactly one code when two reissues race', async () => {
      const user = await makeUser();
      expect(await issueToken(user.id, `${tag}_first_${n}`)).toBe('issued');

      const results = await raceBehindRowLock(user.id, () =>
        ['a', 'b'].map((suffix) =>
          issueToken(user.id, `${tag}_race_${suffix}_${n}`),
        ),
      );

      expect(results).toEqual([
        { status: 'fulfilled', value: 'issued' },
        { status: 'fulfilled', value: 'issued' },
      ]);
      expect(
        await prisma.token.count({
          where: { userId: user.id, type: 'pin_reset' },
        }),
      ).toBe(1);
    });
  },
);
