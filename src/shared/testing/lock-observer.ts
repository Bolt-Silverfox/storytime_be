import { PrismaClient } from '@prisma/client';

const OBSERVER_STATEMENT_TIMEOUT_MS = 1000;

export const clientWithConnections = (
  databaseUrl: string | undefined,
  connections: number,
  options?: string,
): PrismaClient => {
  if (!databaseUrl) return new PrismaClient();
  const url = new URL(databaseUrl);
  url.searchParams.set('connection_limit', String(connections));
  if (options) url.searchParams.set('options', options);
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
};

export const createLockObserver = (
  databaseUrl: string | undefined,
): PrismaClient =>
  clientWithConnections(
    databaseUrl,
    1,
    `-c statement_timeout=${OBSERVER_STATEMENT_TIMEOUT_MS}`,
  );

export const untilBlockedByOrSettled = async (
  observer: PrismaClient,
  lockHolderPid: number,
  contender: Promise<unknown>,
  limitMs: number,
  waiters = 1,
): Promise<void> => {
  const settled = contender.then(
    () => true,
    () => true,
  );
  const deadline = Date.now() + limitMs;
  for (;;) {
    const blocked = observer.$queryRaw<{ blocked: bigint }[]>`
      WITH direct AS (
        SELECT pid FROM pg_stat_activity
        WHERE ${lockHolderPid}::int = ANY(pg_blocking_pids(pid))
      )
      SELECT count(*) AS blocked FROM pg_stat_activity
      WHERE pg_blocking_pids(pid)
        && (ARRAY[${lockHolderPid}::int] || ARRAY(SELECT pid FROM direct))`.then(
      ([row]) => row.blocked >= BigInt(waiters),
    );
    if (await Promise.race([settled, blocked])) return;
    if (Date.now() > deadline) {
      throw new Error(
        `the contender neither settled nor waited on backend ${lockHolderPid} within ${limitMs}ms`,
      );
    }
  }
};
