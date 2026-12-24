import { Logger } from '@nestjs/common';
import Redis from 'ioredis';

/**
 * How long a per-job cron lock is held (seconds). Only needs to outlast the
 * spread between cluster workers firing the same @Cron plus a normal job run,
 * and must stay well below the daily interval so the next scheduled run is free.
 */
const CRON_LOCK_TTL_SECONDS = 10 * 60;
export const CRON_LOCK_READY_TIMEOUT_MS = 5_000;

type LockClient = Pick<Redis, 'set' | 'status' | 'connect' | 'once' | 'off'>;

const untilReady = (redis: LockClient): Promise<void> => {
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
    }, CRON_LOCK_READY_TIMEOUT_MS);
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
): Promise<void> {
  const lockKey = `cron-lock:${jobName}`;
  let acquired: string | null = null;
  try {
    await untilReady(redis);
    acquired = await redis.set(
      lockKey,
      String(process.pid),
      'EX',
      CRON_LOCK_TTL_SECONDS,
      'NX',
    );
  } catch (err) {
    logger.error(
      `${jobName}: failed to acquire cron lock, skipping run: ${
        (err as Error).message
      }`,
    );
    return;
  }

  if (acquired !== 'OK') {
    logger.debug(`${jobName}: another instance holds the cron lock, skipping`);
    return;
  }

  await run();
}
