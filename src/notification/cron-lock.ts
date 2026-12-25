import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import Redis from 'ioredis';

/**
 * How long a per-job cron lock is held (seconds). Only needs to outlast the
 * spread between cluster workers firing the same @Cron plus a normal job run,
 * and must stay well below the daily interval so the next scheduled run is free.
 */
const CRON_LOCK_TTL_SECONDS = 10 * 60;
export const CRON_LOCK_DEADLINE_MS = 5_000;

const RELEASE_IF_OWNER =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

type LockClient = Pick<
  Redis,
  'set' | 'eval' | 'status' | 'connect' | 'once' | 'off'
>;

const remainingUntil = (deadline: number) => Math.max(0, deadline - Date.now());

const beforeDeadline = <T>(promise: Promise<T>, deadline: number) => {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('cron lock deadline passed')),
      remainingUntil(deadline),
    );
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
};

const releaseWhenPossible = (
  redis: LockClient,
  lockKey: string,
  token: string,
) => {
  const release = () => redis.eval(RELEASE_IF_OWNER, 1, lockKey, token);
  release().catch(() => {
    const retry = () => {
      clearTimeout(expiry);
      release().catch(() => undefined);
    };
    const expiry = setTimeout(
      () => redis.off('ready', retry),
      CRON_LOCK_TTL_SECONDS * 1000,
    );
    expiry.unref();
    redis.once('ready', retry);
  });
};

const untilReady = (redis: LockClient, deadline: number): Promise<void> => {
  if (redis.status === 'ready') return Promise.resolve();
  if (redis.status === 'wait') redis.connect().catch(() => undefined);
  return new Promise((resolve, reject) => {
    const onReady = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Redis not ready'));
    }, remainingUntil(deadline));
    const cleanup = () => {
      clearTimeout(timer);
      redis.off('ready', onReady);
    };
    redis.once('ready', onReady);
  });
};

/**
 * Cluster guard. In PM2 cluster mode every worker instance registers and
 * fires the same @Cron, so an unguarded handler runs once per instance. A
 * short-lived Redis lock (SET NX EX) lets exactly one worker win the tick; the
 * others no-op. The lock is intentionally NOT released on completion — it
 * expires via TTL, which also prevents a late/clock-skewed worker from
 * re-running the same tick.
 */
export async function runExclusive(
  redis: LockClient,
  logger: Logger,
  jobName: string,
  run: () => Promise<void>,
  deadlineMs = CRON_LOCK_DEADLINE_MS,
  whenUnavailable: 'skip' | 'run' = 'skip',
): Promise<void> {
  const lockKey = `cron-lock:${jobName}`;
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + deadlineMs;
  let acquired: string | null = null;
  try {
    await untilReady(redis, deadline);
    const request = redis.set(
      lockKey,
      token,
      'EX',
      CRON_LOCK_TTL_SECONDS,
      'NX',
    );
    try {
      acquired = await beforeDeadline(request, deadline);
    } catch (err) {
      request.catch(() => undefined);
      releaseWhenPossible(redis, lockKey, token);
      throw err;
    }
  } catch (err) {
    logger.error(
      `${jobName}: failed to acquire cron lock, ${
        whenUnavailable === 'run' ? 'running without it' : 'skipping run'
      }: ${(err as Error).message}`,
    );
    if (whenUnavailable === 'run') await run();
    return;
  }

  if (acquired !== 'OK') {
    logger.debug(`${jobName}: another instance holds the cron lock, skipping`);
    return;
  }

  await run();
}
