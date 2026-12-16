import { PrismaClient } from '@prisma/client';

const OBSERVER_STATEMENT_TIMEOUT_MS = 1000;

export const withConnections = (
  databaseUrl: string | undefined,
  connections: number,
  options?: string,
): string | undefined => {
  if (!databaseUrl) return undefined;
  const url = new URL(databaseUrl);
  url.searchParams.set('connection_limit', String(connections));
  if (options) url.searchParams.set('options', options);
  return url.toString();
};

export const createLockObserver = (
  databaseUrl: string | undefined,
): PrismaClient =>
  new PrismaClient({
    datasources: {
      db: {
        url: withConnections(
          databaseUrl,
          1,
          `-c statement_timeout=${OBSERVER_STATEMENT_TIMEOUT_MS}`,
        ),
      },
    },
  });

export const untilBlockedByOrSettled = async (
  observer: PrismaClient,
  lockHolderPid: number,
  contender: Promise<unknown>,
  limitMs: number,
): Promise<void> => {
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  contender.then(markSettled, markSettled);
  const deadline = Date.now() + limitMs;
  while (!settled) {
    const [{ blocked }] = await observer.$queryRaw<{ blocked: bigint }[]>`
      SELECT count(*) AS blocked FROM pg_stat_activity
      WHERE ${lockHolderPid}::int = ANY(pg_blocking_pids(pid))`;
    if (blocked > 0n || settled) return;
    if (Date.now() > deadline) {
      throw new Error(
        `the contender neither settled nor waited on backend ${lockHolderPid} within ${limitMs}ms`,
      );
    }
  }
};
