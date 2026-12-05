import { HttpException, OnModuleDestroy } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createServer, connect, Server, Socket } from 'net';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { Redis, RedisOptions } from 'ioredis';
import { PasswordService, RESET_REDIS_MAX_IN_FLIGHT } from './password.service';
import { TokenService } from './token.service';
import { RedisService } from '@/redis/redis.service';
import {
  IAuthRepository,
  IAuthRepositoryTransaction,
  TokenWithUser,
} from '../repositories';
import { makeToken, makeUser } from '@/shared/testing/prisma-fixtures';
import { TokenType } from '../dto/auth.dto';
import { RespCommandReader } from '@/shared/testing/resp-command-reader';
import { AccountAttemptBudget, IssuanceBudget } from './reset-attempt-counter';
import {
  ResetRedisConnection,
  resetRedisOptions,
} from './reset-redis-connection';
import {
  ScratchRedisEndpoint,
  scratchRedisEndpoint,
} from '@/shared/testing/scratch-redis';

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
  compare: jest.fn(),
}));

const url = process.env.RESET_REDIS_SCRATCH_URL;
const d = url ? describe : describe.skip;

d('PasswordService reset attempts against a real Redis', () => {
  const email = 'owner@rt.test';
  const owner = makeUser({ id: 'rt-owner', email });
  let client: Redis | undefined;
  let tokenId: string;
  let admin: Redis;
  let service: PasswordService;
  let tokens: Map<string, TokenWithUser>;
  let failWrites: boolean;
  let repository: IAuthRepository;

  let started: PasswordService[] = [];
  const serviceOn = (redisClient: Redis) => {
    const created = new PasswordService(
      repository,
      { emit: jest.fn() } as unknown as EventEmitter2,
      {
        hashResetCode: (code: string) => `h:${code}`,
        hashToken: () => 'unkeyed-hash-must-not-be-used',
      } as unknown as TokenService,
      { client: redisClient } as unknown as RedisService,
    );
    started.push(created);
    return created;
  };
  const shutDown = (stopped: PasswordService) =>
    (stopped as Partial<OnModuleDestroy>).onModuleDestroy?.();
  const resetConnections = async (base: string) =>
    String(await admin.call('CLIENT', 'LIST'))
      .split('\n')
      .filter((line) => line.includes(` name=${base}:password-reset `))
      .map((line) => ({
        id: /(?:^| )id=(\d+)/.exec(line)![1],
        db: /(?:^| )db=(\d+)/.exec(line)![1],
      }));

  const statusOf = async (work: Promise<unknown>) =>
    work.then(
      () => 200,
      (error: unknown) =>
        error instanceof HttpException ? error.getStatus() : 500,
    );

  const validate = () =>
    statusOf(
      service.validateResetToken('live', email, { token: 'live', email }),
    );
  const reset = () =>
    statusOf(
      service.resetPassword('live', email, 'NewPass1#', {
        token: 'live',
        email,
        newPassword: 'NewPass1#',
      }),
    );
  const guessWrong = () =>
    statusOf(
      service.validateResetToken('nope', email, { token: 'nope', email }),
    );

  const counterKey = () => `password-reset:token-failures:${tokenId}`;
  const accountCounterKey = `password-reset:account-misses:${createHash(
    'sha256',
  )
    .update(email)
    .digest('hex')}`;
  const spareCounterKey = () =>
    `password-reset:token-failures:${tokenId}-spare`;
  const waitFor = async (condition: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const check = Promise.resolve(condition());
      check.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const met = await Promise.race([
        check,
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), deadline - Date.now());
        }),
      ]).finally(() => clearTimeout(timer));
      if (met) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Expected Redis state was not reached within 6s');
  };

  const runId = randomUUID();
  const unrelatedKey = `unrelated:${runId}`;
  const clientName = `rt-reset-under-test-${runId}`;
  const noSelectUser = `rt-reset-noselect-${runId}`;
  const proxyName = `rt-reset-proxy-${runId}`;
  let testNumber = 0;
  let endpoint: ScratchRedisEndpoint;
  let sentinelWritten = false;
  let aclUserRequested = false;
  const pendingAdminKey = () => `${counterKey()}-admin-pending`;
  const probeAdminKey = () => `${counterKey()}-admin-probe`;
  const verifiedOnly: RedisOptions = {
    lazyConnect: true,
    commandTimeout: 2000,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  };

  const withinDeadline = async <T>(work: Promise<T>, what: string) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${what} did not answer within 2s`)),
            2000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const assertOnScratchDb = async (connection: Redis, what: string) => {
    const info = String(
      await withinDeadline(connection.call('CLIENT', 'INFO'), what),
    );
    if (/(?:^| )db=(\d+)/.exec(info)?.[1] !== String(endpoint.db)) {
      throw new Error(`${what} is not on the scratch database`);
    }
  };

  const openAdmin = async () => {
    const opened = new Redis({ ...endpoint, ...verifiedOnly });
    try {
      await withinDeadline(opened.connect(), 'Admin connection');
      await assertOnScratchDb(opened, 'Admin connection');
      return opened;
    } catch (error) {
      opened.disconnect();
      throw error;
    }
  };
  const scratchAdmin = async () => {
    if (admin.status !== 'ready') {
      admin.disconnect();
      admin = await openAdmin();
    }
    await assertOnScratchDb(admin, 'Admin connection');
    return admin;
  };

  beforeAll(async () => {
    endpoint = scratchRedisEndpoint(url!);
    admin = await openAdmin();
    if ((await admin.set(unrelatedKey, 'kept', 'EX', 600)) !== 'OK') {
      throw new Error('Sentinel key was not written');
    }
    sentinelWritten = true;
  });

  afterAll(async () => {
    if (!admin) return;
    try {
      const cleanup = await scratchAdmin();
      try {
        if (aclUserRequested) {
          await cleanup.call('ACL', 'DELUSER', noSelectUser);
        }
      } finally {
        if (sentinelWritten) await cleanup.del(unrelatedKey);
      }
    } finally {
      admin.disconnect();
    }
  });

  beforeEach(async () => {
    tokenId = `tok-${runId}-${++testNumber}`;
    client = new Redis({
      ...endpoint,
      enableOfflineQueue: true,
      maxRetriesPerRequest: null,
      retryStrategy: () => 2500,
      connectionName: clientName,
    });
    await assertOnScratchDb(client, 'Client under test');
    await scratchAdmin();
    failWrites = false;
    tokens = new Map([
      [
        'h:live',
        {
          ...makeToken({
            id: tokenId,
            userId: owner.id,
            token: 'h:live',
            type: TokenType.PASSWORD_RESET,
            expiresAt: new Date(Date.now() + 3600_000),
          }),
          user: owner,
        },
      ],
    ]);
    repository = {
      findTokensByUserEmail: (owner: string) =>
        Promise.resolve(
          [...tokens.values()].filter(
            (t) => t.user.email.toLowerCase() === owner.toLowerCase(),
          ),
        ),
      findTokenByHashedToken: (hash: string) =>
        Promise.resolve(tokens.get(hash) ?? null),
      deleteToken: (id: string) => {
        for (const [hash, t] of tokens) if (t.id === id) tokens.delete(hash);
        return Promise.resolve();
      },
      transaction: async (fn: (tx: IAuthRepositoryTransaction) => unknown) => {
        const snapshot = new Map(tokens);
        try {
          return await fn({
            consumeToken: (id: string) => {
              const found = [...tokens].find(([, t]) => t.id === id);
              if (found) tokens.delete(found[0]);
              return Promise.resolve(Boolean(found));
            },
            updateUser: () =>
              failWrites
                ? Promise.reject(new Error('db unavailable'))
                : Promise.resolve(owner),
            deleteAllUserSessions: () => Promise.resolve(),
          } as unknown as IAuthRepositoryTransaction);
        } catch (error) {
          tokens = snapshot;
          throw error;
        }
      },
      findKnownUserIP: () => Promise.resolve(null),
      recordUserIP: () => Promise.resolve(),
    } as unknown as IAuthRepository;
    service = serviceOn(client);
  });

  afterEach(async () => {
    await Promise.all(started.map(shutDown));
    started = [];
    client?.disconnect();
    client = undefined;
    if (!sentinelWritten) return;
    await (
      await scratchAdmin()
    ).del(
      counterKey(),
      spareCounterKey(),
      accountCounterKey,
      pendingAdminKey(),
      probeAdminKey(),
    );
  });

  const replyProxy = async (
    options: RedisOptions = {
      enableOfflineQueue: true,
      maxRetriesPerRequest: null,
      retryStrategy: () => 300,
    },
  ) => {
    const sockets: Socket[] = [];
    const held: Array<() => void> = [];
    const state = {
      mode: 'passed' as 'passed' | 'held' | 'dropped',
    };
    const stalled = new Set<Socket>();
    const sent = new Map<string, number>();
    const proxy: Server = createServer((downstream) => {
      const server = connect(endpoint.port, endpoint.host);
      sockets.push(downstream, server);
      const commands = new RespCommandReader();
      downstream.on('data', (chunk: Buffer) => {
        for (const name of commands.push(chunk)) {
          sent.set(name, (sent.get(name) ?? 0) + 1);
        }
        server.write(chunk);
      });
      server.on('data', (chunk) => {
        if (stalled.has(downstream)) return;
        if (state.mode === 'passed') downstream.write(chunk);
        else if (state.mode === 'held')
          held.push(() => downstream.write(chunk));
      });
      downstream.on('close', () => server.destroy());
      server.on('close', () => downstream.destroy());
      downstream.on('error', () => undefined);
      server.on('error', () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', () => {
        proxy.off('error', reject);
        resolve();
      });
    });
    const { port } = proxy.address() as { port: number };
    const proxied = new Redis({
      host: '127.0.0.1',
      port,
      username: endpoint.username,
      password: endpoint.password,
      db: endpoint.db,
      ...options,
      connectionName: proxyName,
    });
    const close = async () => {
      proxied.disconnect();
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => proxy.close(resolve));
    };
    try {
      if (options.lazyConnect) {
        await withinDeadline(proxied.connect(), 'Reply proxy');
      }
      await assertOnScratchDb(proxied, 'Reply proxy');
    } catch (error) {
      await close();
      throw error;
    }
    return {
      client: proxied,
      get replies() {
        return state.mode;
      },
      set replies(mode: 'passed' | 'held' | 'dropped') {
        state.mode = mode;
        if (mode === 'passed') held.splice(0).forEach((flush) => flush());
      },
      reset: () => sockets.forEach((socket) => socket.destroy()),
      stallOpenSockets: () => sockets.forEach((socket) => stalled.add(socket)),
      get evalsSent() {
        return sent.get('eval') ?? 0;
      },
      sent: (name: string) => sent.get(name) ?? 0,
      close,
    };
  };

  const deniedSelects = async (username: string, connectionName: string) =>
    ((await admin.call('ACL', 'LOG')) as unknown[][])
      .map((entry) => {
        const fields = new Map<string, unknown>();
        for (let i = 0; i < entry.length; i += 2) {
          fields.set(String(entry[i]), entry[i + 1]);
        }
        return fields;
      })
      .filter(
        (fields) =>
          fields.get('username') === username &&
          fields.get('object') === 'select' &&
          String(fields.get('client-info')).includes(
            ` name=${connectionName} `,
          ),
      )
      .reduce((total, fields) => total + Number(fields.get('count')), 0);

  const fourWrongGuesses = async () => {
    for (let i = 0; i < 4; i++) expect(await guessWrong()).toBe(404);
  };

  it('refuses admin writes after the admin socket drops instead of replaying them on a new socket', async () => {
    const dropped = await openAdmin();
    try {
      const ended = new Promise((resolve) => dropped.once('end', resolve));
      await admin.call(
        'CLIENT',
        'KILL',
        'ID',
        String(await dropped.call('CLIENT', 'ID')),
      );
      await withinDeadline(ended, 'Dropped admin connection');

      await expect(
        dropped.set(probeAdminKey(), 'replayed', 'PX', 5000),
      ).rejects.toThrow();
      expect(await admin.exists(probeAdminKey())).toBe(0);
    } finally {
      dropped.disconnect();
    }
  });

  it('fails an admin write that is pending when its socket drops and never sends it again', async () => {
    const link = await replyProxy(verifiedOnly);
    try {
      link.replies = 'held';
      const pending = link.client.set(
        pendingAdminKey(),
        'pending',
        'PX',
        60_000,
      );
      let settled = false;
      const outcome = pending
        .then(
          () => 'resolved',
          (error: Error) => error.message,
        )
        .finally(() => {
          settled = true;
        });
      await waitFor(async () => (await admin.exists(pendingAdminKey())) === 1);
      expect(await admin.get(pendingAdminKey())).toBe('pending');
      expect(link.sent('set')).toBe(1);
      expect(settled).toBe(false);

      link.reset();

      expect(await withinDeadline(outcome, 'Pending admin write')).not.toBe(
        'resolved',
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(link.sent('set')).toBe(1);
      expect(link.client.status).toBe('end');
    } finally {
      await link.close();
    }
  }, 15_000);

  it('answers 503 and keeps no count on any database when the reset connection cannot select the scratch database', async () => {
    const secret = randomBytes(32).toString('hex');
    let restricted: Redis | undefined;
    const databaseZero = new Redis({ ...endpoint, ...verifiedOnly, db: 0 });
    try {
      aclUserRequested = true;
      await admin.call(
        'ACL',
        'SETUSER',
        noSelectUser,
        'reset',
        'on',
        `>${secret}`,
        `~${counterKey()}`,
        `~${accountCounterKey}`,
        '+eval',
        '+get',
        '+incr',
        '+time',
        '+hgetall',
        '+hget',
        '+hset',
        '+hincrby',
        '+hdel',
        '+pttl',
        '+pexpire',
        '+info',
        '+ping',
        '+quit',
        '+client|setname',
      );
      restricted = new Redis({
        ...endpoint,
        username: noSelectUser,
        password: secret,
        connectionName: clientName,
        lazyConnect: true,
      });
      restricted.on('error', () => undefined);
      service = serviceOn(restricted);

      expect(await guessWrong()).toBe(503);
      expect(tokens.size).toBe(1);
      expect(await admin.exists(counterKey())).toBe(0);
      await withinDeadline(databaseZero.connect(), 'Database 0 reader');
      const info = String(await databaseZero.call('CLIENT', 'INFO'));
      expect(/(?:^| )db=(\d+)/.exec(info)?.[1]).toBe('0');
      expect(await databaseZero.exists(counterKey())).toBe(0);
      expect(
        await deniedSelects(noSelectUser, `${clientName}:password-reset`),
      ).toBeGreaterThan(0);
      expect(restricted.status).toBe('wait');

      await admin.call('ACL', 'SETUSER', noSelectUser, '+select');
      await Promise.all(started.map(shutDown));
      started = [];
      restricted.disconnect();
      restricted = new Redis({
        ...endpoint,
        username: noSelectUser,
        password: secret,
        connectionName: clientName,
        lazyConnect: true,
      });
      restricted.on('error', () => undefined);
      service = serviceOn(restricted);

      expect(await guessWrong()).toBe(404);
      expect(await admin.get(counterKey())).toBe('1');
      expect(await databaseZero.exists(counterKey())).toBe(0);
    } finally {
      await Promise.all(started.map(shutDown));
      started = [];
      restricted?.disconnect();
      databaseZero.disconnect();
      await (await scratchAdmin()).call('ACL', 'DELUSER', noSelectUser);
    }
  });

  describe('account attempt budget on the real Redis', () => {
    let connection: ResetRedisConnection;
    const budget = (leaseMs = 60_000) =>
      new AccountAttemptBudget(connection, 86_400_000, leaseMs, 2);

    beforeEach(() => {
      connection = new ResetRedisConnection(
        () =>
          new Redis({ ...endpoint, ...resetRedisOptions(2000, clientName) }),
        {
          timeoutMs: 2000,
          maxInFlight: 4,
          tripAfterTimeouts: 3,
          cooldownMs: 1000,
        },
      );
    });
    afterEach(() => connection.close());

    it('removes the counter when the only attempt in it is released', async () => {
      const { attempt } = await budget().charge(counterKey());

      await budget().release(counterKey(), attempt);

      expect(await admin.exists(counterKey())).toBe(0);
    });

    it('keeps the misses and their window TTL when an attempt is released', async () => {
      const first = await budget().charge(counterKey());
      await budget().confirmMiss(counterKey(), first.attempt);
      const second = await budget().charge(counterKey());

      await budget().release(counterKey(), second.attempt);

      expect(await admin.hgetall(counterKey())).toEqual({ misses: '1' });
      expect(await admin.pttl(counterKey())).toBeGreaterThan(86_000_000);
    });

    it('counts pending attempts toward the cap and records refused ones as misses', async () => {
      const charges = [
        await budget().charge(counterKey()),
        await budget().charge(counterKey()),
        await budget().charge(counterKey()),
      ];

      expect(charges.map((c) => c.admitted)).toEqual([true, true, false]);
      expect(await admin.hget(counterKey(), 'misses')).toBe('1');
    });

    it('stops counting an attempt that was never settled once its lease lapses', async () => {
      await budget(50).charge(counterKey());
      await budget(50).charge(counterKey());
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect((await budget().charge(counterKey())).admitted).toBe(true);
    });

    it('opens a full window for the first attempt after earlier ones lapsed', async () => {
      await budget(50).charge(counterKey());
      expect(await admin.pexpire(counterKey(), 60_000)).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 100));

      await budget().charge(counterKey());

      expect(await admin.pttl(counterKey())).toBeGreaterThan(86_000_000);
    });
  });

  describe('issuance budget on the real Redis', () => {
    let connection: ResetRedisConnection;
    let budget: IssuanceBudget;
    const key = () => counterKey();
    const issuedCount = async () => admin.hget(key(), 'count');

    beforeEach(() => {
      connection = new ResetRedisConnection(
        () =>
          new Redis({ ...endpoint, ...resetRedisOptions(2000, clientName) }),
        {
          timeoutMs: 2000,
          maxInFlight: 4,
          tripAfterTimeouts: 3,
          cooldownMs: 1000,
        },
      );
      budget = new IssuanceBudget(connection, 3_600_000, 2);
    });
    afterEach(() => connection.close());

    const expectShortenedTtl = async () => {
      const ttl = await admin.pttl(key());
      expect(ttl).toBeLessThanOrEqual(900_000);
      expect(ttl).toBeGreaterThan(800_000);
    };

    it('admits up to its capacity in one window and sets the window TTL once', async () => {
      const first = await budget.admit(key());
      expect(await admin.pttl(key())).toBeGreaterThan(3_500_000);
      expect(await admin.pttl(key())).toBeLessThanOrEqual(3_600_000);
      expect(await admin.pexpire(key(), 900_000)).toBe(1);

      const second = await budget.admit(key());

      expect(first.admitted).toBe(true);
      expect(second).toEqual({ admitted: true, window: first.window });
      expect(await issuedCount()).toBe('2');
      await expectShortenedTtl();
    });

    it('leaves the budget and its TTL unchanged when it denies a request', async () => {
      await budget.admit(key());
      await budget.admit(key());
      expect(await admin.pexpire(key(), 900_000)).toBe(1);

      const denied = await budget.admit(key());

      expect(denied.admitted).toBe(false);
      expect(await issuedCount()).toBe('2');
      await expectShortenedTtl();
    });

    it('returns a released slot to the window that admitted it, keeping the TTL and never going below zero', async () => {
      const admitted = await budget.admit(key());
      await budget.admit(key());
      expect(await admin.pexpire(key(), 900_000)).toBe(1);

      await budget.release(key(), admitted.window);
      expect(await issuedCount()).toBe('1');
      await expectShortenedTtl();
      await budget.release(key(), admitted.window);
      await budget.release(key(), admitted.window);

      expect(await issuedCount()).toBe('0');
      await expectShortenedTtl();
      expect((await budget.admit(key())).admitted).toBe(true);
    });

    it('ignores a release from a window that has rolled over and creates nothing for a missing window', async () => {
      const stale = await budget.admit(key());
      expect(await admin.pexpire(key(), 1)).toBe(1);
      await waitFor(async () => (await admin.exists(key())) === 0);
      expect(await admin.exists(key())).toBe(0);

      await budget.release(key(), stale.window);
      expect(await admin.exists(key())).toBe(0);

      const fresh = await budget.admit(key());
      expect(fresh.window).not.toBe(stale.window);
      expect(await admin.pexpire(key(), 900_000)).toBe(1);
      await budget.release(key(), stale.window);

      expect(await issuedCount()).toBe('1');
      await expectShortenedTtl();
    });
  });

  it('burns the code after five wrong guesses and sets the window TTL', async () => {
    for (let i = 0; i < 5; i++) expect(await guessWrong()).toBe(404);
    expect(tokens.size).toBe(0);
    tokens.set('h:spare', {
      ...makeToken({
        id: `${tokenId}-spare`,
        userId: owner.id,
        token: 'h:spare',
        type: TokenType.PASSWORD_RESET,
        expiresAt: new Date(Date.now() + 3600_000),
      }),
      user: owner,
    });
    expect(await validate()).toBe(404);
    expect(await admin.get(spareCounterKey())).toBe('1');
    const key = counterKey();
    expect(await admin.ttl(key)).toBeGreaterThan(86_300);
    expect(await admin.ttl(key)).toBeLessThanOrEqual(86_400);
  });

  it('counts all twenty concurrent wrong guesses against the account, lets only ten reach the code, and burns it', async () => {
    const statuses = await Promise.all(
      Array.from({ length: 20 }, () => guessWrong()),
    );

    expect(statuses.every((s) => s === 404)).toBe(true);
    expect(await admin.hget(accountCounterKey, 'misses')).toBe('20');
    expect(await admin.get(counterKey())).toBe('10');
    expect(tokens.size).toBe(0);
  });

  it('gives a window left without a TTL an expiry on the next attempt', async () => {
    await guessWrong();
    const key = counterKey();
    expect(await admin.persist(key)).toBe(1);
    expect(await admin.pttl(key)).toBe(-1);

    await guessWrong();

    expect(await admin.pttl(key)).toBeGreaterThan(86_300_000);
    expect(await admin.pttl(key)).toBeLessThanOrEqual(86_400_000);
  });

  it('gives a window left without a TTL an expiry when a valid code reads it', async () => {
    await guessWrong();
    const key = counterKey();
    expect(await admin.set(key, '4')).toBe('OK');
    expect(await admin.pttl(key)).toBe(-1);
    failWrites = true;

    expect(await reset()).toBe(500);

    expect(await admin.pttl(key)).toBeGreaterThan(86_300_000);
    expect(await admin.pttl(key)).toBeLessThanOrEqual(86_400_000);
  });

  it('never writes the counter for a valid code whose password write rolls back, so the same code still works', async () => {
    await fourWrongGuesses();
    const key = counterKey();
    failWrites = true;

    expect(await reset()).toBe(500);
    expect(await admin.get(key)).toBe('4');

    failWrites = false;
    expect(await reset()).toBe(200);
    expect(tokens.size).toBe(0);
  });

  it('answers 503 while replies are held back and leaves the owner able to reset afterwards', async () => {
    const link = await replyProxy();
    try {
      service = serviceOn(link.client);
      await fourWrongGuesses();
      link.replies = 'held';
      const started = Date.now();

      expect(await validate()).toBe(503);
      expect(Date.now() - started).toBeLessThan(2800);

      link.replies = 'passed';
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await reset()).toBe(200);
      expect(tokens.size).toBe(0);
      expect(await admin.exists(counterKey())).toBe(0);
    } finally {
      await link.close();
    }
  }, 15_000);

  it('fills the in-flight cap with reset commands on a client whose replies never arrive and sends nothing more while it is full', async () => {
    const link = await replyProxy();
    try {
      service = serviceOn(link.client);
      expect(await validate()).toBe(200);
      link.replies = 'dropped';
      const before = link.evalsSent;

      const admitted = Array.from({ length: RESET_REDIS_MAX_IN_FLIGHT }, () =>
        guessWrong(),
      );
      await waitFor(
        () => link.evalsSent - before === RESET_REDIS_MAX_IN_FLIGHT,
      );
      expect(link.evalsSent - before).toBe(RESET_REDIS_MAX_IN_FLIGHT);

      const refused = await Promise.all(
        Array.from({ length: RESET_REDIS_MAX_IN_FLIGHT * 2 }, () =>
          guessWrong(),
        ),
      );
      expect(new Set(refused)).toEqual(new Set([503]));
      expect(link.evalsSent - before).toBe(RESET_REDIS_MAX_IN_FLIGHT);

      expect(new Set(await Promise.all(admitted))).toEqual(new Set([503]));
      expect(link.evalsSent - before).toBe(RESET_REDIS_MAX_IN_FLIGHT);
    } finally {
      await link.close();
    }
  }, 15_000);

  it('replaces a reset connection whose socket stays open but never replies, so resets work again without a restart', async () => {
    const link = await replyProxy();
    try {
      service = serviceOn(link.client);
      expect(await validate()).toBe(200);
      link.stallOpenSockets();

      for (let i = 0; i < 3; i++) expect(await guessWrong()).toBe(503);
      await new Promise((resolve) => setTimeout(resolve, 1100));

      expect(await validate()).toBe(200);
      expect(await reset()).toBe(200);
      const live = await resetConnections(proxyName);
      expect(live).toHaveLength(1);
      expect(live[0].db).toBe(String(endpoint.db));
    } finally {
      await link.close();
    }
  }, 30_000);

  it('opens its reset connection on the scratch database and closes it on shutdown', async () => {
    expect(await validate()).toBe(200);
    const live = await resetConnections(clientName);
    expect(live.map((connection) => connection.db)).toEqual([
      String(endpoint.db),
    ]);

    await shutDown(service);
    await waitFor(
      async () => (await resetConnections(clientName)).length === 0,
    );
    expect(await resetConnections(clientName)).toEqual([]);
  }, 15_000);

  it('fails fast while the connection is down and lets the owner reset after reconnecting', async () => {
    await fourWrongGuesses();
    const [killed] = await resetConnections(clientName);
    expect(await admin.call('CLIENT', 'KILL', 'ID', killed.id)).toBe(1);

    const startedAt = Date.now();
    expect(await validate()).toBe(503);
    expect(Date.now() - startedAt).toBeLessThan(500);

    await waitFor(async () =>
      (await resetConnections(clientName)).some((c) => c.id !== killed.id),
    );
    const replacements = (await resetConnections(clientName)).filter(
      (c) => c.id !== killed.id,
    );
    expect(replacements).toHaveLength(1);
    expect(replacements[0].db).toBe(String(endpoint.db));
    expect(await reset()).toBe(200);
    expect(tokens.size).toBe(0);
    expect(await admin.exists(counterKey())).toBe(0);
  }, 15_000);

  it('leaves the counter alone when a valid code meets lost replies, so the code works once Redis answers again', async () => {
    const link = await replyProxy();
    try {
      service = serviceOn(link.client);
      await fourWrongGuesses();
      const key = counterKey();
      link.replies = 'dropped';

      expect(await validate()).toBe(503);
      expect(await admin.get(key)).toBe('4');

      const [dropped] = await resetConnections(proxyName);
      link.replies = 'passed';
      link.reset();
      await waitFor(async () =>
        (await resetConnections(proxyName)).some((c) => c.id !== dropped.id),
      );
      const replacements = (await resetConnections(proxyName)).filter(
        (c) => c.id !== dropped.id,
      );
      expect(replacements).toHaveLength(1);
      expect(replacements[0].db).toBe(String(endpoint.db));

      expect(await admin.get(key)).toBe('4');
      expect(await reset()).toBe(200);
      expect(tokens.size).toBe(0);
      expect(await admin.exists(counterKey())).toBe(0);
    } finally {
      await link.close();
    }
  }, 30_000);

  it('leaves keys it does not own in the scratch database', async () => {
    expect(await admin.get(unrelatedKey)).toBe('kept');
  });
});
