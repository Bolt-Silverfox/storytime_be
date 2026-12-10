import { randomUUID } from 'crypto';
import { Redis } from 'ioredis';
import { FakeRedisClient } from '@/shared/testing/fake-redis';
import { scratchRedisEndpoint } from '@/shared/testing/scratch-redis';
import { AccountAttemptBudget } from './reset-attempt-counter';
import {
  ResetRedisConnection,
  resetRedisOptions,
} from './reset-redis-connection';

type Target = {
  open: () => Redis;
  misses: (key: string) => Promise<number | undefined>;
  exists: (key: string) => Promise<boolean>;
  ttl: (key: string) => Promise<number>;
  close: () => Promise<void>;
};

const fakeTarget = (): Target => {
  const fake = new FakeRedisClient();
  return {
    open: () => fake.duplicate() as unknown as Redis,
    misses: (key) => Promise.resolve(fake.failures(key)),
    exists: (key) => Promise.resolve(fake.liveKeys().includes(key)),
    ttl: (key) => {
      const index = fake.liveKeys().indexOf(key);
      return Promise.resolve(index < 0 ? -2 : (fake.ttls.get(key) ?? -1));
    },
    close: () => Promise.resolve(),
  };
};

const realTarget = (url: string) => (): Target => {
  const endpoint = scratchRedisEndpoint(url);
  const admin = new Redis({ ...endpoint });
  return {
    open: () =>
      new Redis({
        ...endpoint,
        ...resetRedisOptions(2000, `rt-budget-${randomUUID()}`),
      }),
    misses: async (key) => {
      const stored = await admin.hget(key, 'misses');
      return stored === null ? undefined : Number(stored);
    },
    exists: async (key) => (await admin.exists(key)) === 1,
    ttl: (key) => admin.pttl(key),
    close: async () => {
      await admin.quit();
    },
  };
};

const scratchUrl = process.env.RESET_REDIS_SCRATCH_URL;
const targets: [string, () => Target][] = [['fake Redis', fakeTarget]];
if (scratchUrl) targets.push(['real Redis', realTarget(scratchUrl)]);

describe.each(targets)('AccountAttemptBudget on %s', (_name, makeTarget) => {
  const WINDOW_MS = 86_400_000;
  const LEASE_MS = 60_000;
  let target: Target;
  let connection: ResetRedisConnection;
  let now: number;
  let key: string;
  const budget = () =>
    new AccountAttemptBudget(connection, WINDOW_MS, LEASE_MS, 2, () => now);

  beforeEach(() => {
    target = makeTarget();
    connection = new ResetRedisConnection(() => target.open(), {
      timeoutMs: 2000,
      maxInFlight: 8,
      tripAfterTimeouts: 3,
      cooldownMs: 1000,
    });
    now = 1_000_000;
    key = `password-reset:account-misses:budget-spec-${randomUUID()}`;
  });
  afterEach(async () => {
    await connection.close();
    await target.close();
  });

  it('counts live leases toward the cap and refuses further attempts without recording a miss', async () => {
    const charges = [
      await budget().charge(key),
      await budget().charge(key),
      await budget().charge(key),
    ];

    expect(charges.map((c) => c.admitted)).toEqual([true, true, false]);
    expect(await target.misses(key)).toBeUndefined();
  });

  it('refuses without recording once recorded misses fill the cap', async () => {
    for (let i = 0; i < 2; i++) {
      const charge = await budget().charge(key);
      await budget().confirmMiss(key, charge.attempt);
    }

    expect((await budget().charge(key)).admitted).toBe(false);
    expect(await target.misses(key)).toBe(2);
  });

  it('drops lapsed leases, so their slots take new attempts', async () => {
    await budget().charge(key);
    await budget().charge(key);
    now += LEASE_MS;

    expect((await budget().charge(key)).admitted).toBe(true);
    expect((await budget().charge(key)).admitted).toBe(true);
    expect(await target.misses(key)).toBeUndefined();
  });

  it('turns a confirmed lease into one miss and frees its slot', async () => {
    const wrong = await budget().charge(key);
    const right = await budget().charge(key);

    expect(await budget().confirmMiss(key, wrong.attempt)).toBe(true);
    expect(await budget().release(key, right.attempt)).toBe(true);

    expect(await target.misses(key)).toBe(1);
    expect((await budget().charge(key)).admitted).toBe(true);
  });

  it('reports a lapsed lease as not live to confirm, release and check, and still records the late miss', async () => {
    const [first, second, third] = [
      await budget().charge(key),
      await budget().charge(key),
      await budget().charge(key),
    ];
    expect(third.admitted).toBe(false);
    now += LEASE_MS;

    expect(await budget().isLive(key, first.attempt)).toBe(false);
    expect(await budget().confirmMiss(key, second.attempt)).toBe(false);
    expect(await budget().release(key, first.attempt)).toBe(false);
    expect(await target.misses(key)).toBe(1);
  });

  it('says a lease is live until it lapses', async () => {
    const charge = await budget().charge(key);
    now += LEASE_MS - 1;

    expect(await budget().isLive(key, charge.attempt)).toBe(true);
  });

  it('removes the counter when its only lease is released', async () => {
    const charge = await budget().charge(key);

    await budget().release(key, charge.attempt);

    expect(await target.exists(key)).toBe(false);
  });

  it('keeps the misses and the window TTL when a lease is released', async () => {
    const wrong = await budget().charge(key);
    await budget().confirmMiss(key, wrong.attempt);
    const right = await budget().charge(key);

    await budget().release(key, right.attempt);

    expect(await target.misses(key)).toBe(1);
    expect(await target.ttl(key)).toBeGreaterThan(WINDOW_MS - 60_000);
  });
});
