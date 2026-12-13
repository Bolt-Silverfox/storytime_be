import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { PrismaAvatarRepository } from '@/avatar/repositories/prisma-avatar.repository';
import { PrismaAuthRepository } from './prisma-auth.repository';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb(
  'account takeover racing an admin avatar upload (real Postgres)',
  () => {
    const prisma = new PrismaService();
    const raw = new PrismaClient();
    const auth = new PrismaAuthRepository(prisma);
    const avatars = new PrismaAvatarRepository(prisma);
    const tag = `tko_${Date.now()}`;
    const WAIT_LIMIT_MS = 5000;

    afterAll(async () => {
      await raw.user.updateMany({
        where: { email: { startsWith: tag } },
        data: { preferredVoiceId: null, avatarId: null },
      });
      await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
      await raw.avatar.deleteMany({ where: { name: { startsWith: tag } } });
      await prisma.$disconnect();
      await raw.$disconnect();
    });

    const backendBlockedBy = async (holderPid: number): Promise<number> => {
      const deadline = Date.now() + WAIT_LIMIT_MS;
      for (;;) {
        const rows = await raw.$queryRaw<{ pid: number }[]>`
        SELECT pid FROM pg_stat_activity
        WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
        if (rows.length > 0) return rows[0].pid;
        if (Date.now() > deadline) {
          throw new Error(
            `no backend waited on ${holderPid} within ${WAIT_LIMIT_MS}ms`,
          );
        }
      }
    };

    it('completes both when the admin sorts before the registrant and prefers its voice', async () => {
      const [first, second] = await Promise.all(
        [0, 1].map((i) =>
          raw.user.create({
            data: { email: `${tag}_${i}@example.com`, passwordHash: 'x' },
          }),
        ),
      );
      const [admin, registrant] =
        first.id < second.id ? [first, second] : [second, first];
      const voice = await raw.voice.create({
        data: { userId: registrant.id, name: 'eve', type: 'uploaded' },
      });
      await raw.user.update({
        where: { id: admin.id },
        data: { preferredVoiceId: voice.id },
      });
      const adminSession = await raw.session.create({
        data: {
          userId: admin.id,
          token: `${tag}_admin`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await raw.session.create({
        data: {
          userId: registrant.id,
          token: `${tag}_registrant`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      let takeover: Promise<unknown> | undefined;
      let upload: Promise<unknown> | undefined;
      await raw.$transaction(async (gate) => {
        const [{ pid }] = await gate.$queryRaw<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        await gate.$queryRaw`SELECT id FROM sessions WHERE "userId" = ${registrant.id} FOR UPDATE`;
        takeover = auth.linkGoogleAccountIfUnset(registrant.id, `g-${tag}`, {
          verifiedEmail: registrant.email,
          replacementPasswordHash: 'replaced',
        });
        takeover.catch(() => undefined);
        const takeoverPid = await backendBlockedBy(pid);
        upload = avatars.replaceAndAssignUserAvatar(
          registrant.id,
          `${tag}_avatar`,
          {
            url: 'https://cdn.test/a.png',
            publicId: null,
            isSystemAvatar: false,
          },
          { userId: admin.id, sessionId: adminSession.id },
        );
        upload.catch(() => undefined);
        await backendBlockedBy(takeoverPid);
      });

      await expect(takeover).resolves.toMatchObject({ count: 1 });
      await expect(upload).resolves.toBeDefined();
      expect(
        (await raw.user.findUniqueOrThrow({ where: { id: admin.id } }))
          .preferredVoiceId,
      ).toBeNull();
    });
  },
);
