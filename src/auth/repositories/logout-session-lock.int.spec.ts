import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { PrismaAuthRepository } from './prisma-auth.repository';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('logout and the user-row lock (real Postgres)', () => {
  const prisma = new PrismaService();
  const raw = new PrismaClient();
  const repository = new PrismaAuthRepository(prisma);
  const tag = `logoutlock_${Date.now()}`;
  const BLOCKED_WAIT_LIMIT_MS = 5000;

  afterAll(async () => {
    await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  const untilBlockedByOrSettled = async (
    lockHolderPid: number,
    contender: Promise<unknown>,
  ) => {
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    contender.then(markSettled, markSettled);
    const deadline = Date.now() + BLOCKED_WAIT_LIMIT_MS;
    while (!settled) {
      const [{ blocked }] = await raw.$queryRaw<{ blocked: bigint }[]>`
        SELECT count(*) AS blocked FROM pg_stat_activity
        WHERE ${lockHolderPid}::int = ANY(pg_blocking_pids(pid))`;
      if (blocked > 0n) return;
      if (Date.now() > deadline) {
        throw new Error(
          `logout neither settled nor waited on backend ${lockHolderPid} within ${BLOCKED_WAIT_LIMIT_MS}ms`,
        );
      }
    }
  };

  it('waits for a write holding the user row before it deletes the session', async () => {
    const user = await raw.user.create({
      data: { email: `${tag}@example.com`, passwordHash: 'x' },
    });
    const session = await raw.session.create({
      data: {
        userId: user.id,
        token: `${tag}_token`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    let logout: Promise<void> | undefined;
    let liveWhileHeld = 0;

    await raw.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      logout = repository.deleteSession(session.id);
      await untilBlockedByOrSettled(pid, logout);
      liveWhileHeld = await tx.session.count({ where: { id: session.id } });
    });
    await logout;

    expect(liveWhileHeld).toBe(1);
    expect(await raw.session.count({ where: { id: session.id } })).toBe(0);
  });
});
