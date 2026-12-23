import { Logger } from '@nestjs/common';
import Redis from 'ioredis';

/**
 * How long a per-job cron lock is held (seconds). Only needs to outlast the
 * spread between cluster workers firing the same @Cron plus a normal job run,
 * and must stay well below the daily interval so the next scheduled run is free.
 */
const CRON_LOCK_TTL_SECONDS = 10 * 60;

/**
 * Cluster guard. In PM2 cluster mode every worker instance registers and
 * fires the same @Cron, so an unguarded handler runs once per instance. A
 * short-lived Redis lock (SET NX EX) lets exactly one worker win the tick; the
 * others no-op. The lock is intentionally NOT released on completion — it
 * expires via TTL, which also prevents a late/clock-skewed worker from
 * re-running the same tick.
 */
export async function runExclusive(
  redis: Pick<Redis, 'set'>,
  logger: Logger,
  jobName: string,
  run: () => Promise<void>,
): Promise<void> {
  const lockKey = `cron-lock:${jobName}`;
  let acquired: string | null = null;
  try {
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
