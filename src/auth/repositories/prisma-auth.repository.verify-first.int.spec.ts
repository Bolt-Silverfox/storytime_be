import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import {
  clientWithConnections,
  createLockObserver,
  untilBlockedByOrSettled,
} from '@/shared/testing/lock-observer';
import { TokenType } from '../dto/auth.dto';
import { PrismaAuthRepository } from './prisma-auth.repository';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const BLOCKED_WAIT_LIMIT_MS = 5000;
const MAX_ATTEMPTS = 5;

describeDb(
  'PrismaAuthRepository verify-first registration (real Postgres)',
  () => {
    const prisma = clientWithConnections(process.env.DATABASE_URL, 6);
    const observer = createLockObserver(process.env.DATABASE_URL);
    const repo = new PrismaAuthRepository(prisma as unknown as PrismaService);
    const tag = `verify-first-${randomUUID()}`;
    let counter = 0;

    const newEmail = () => `${tag}-${counter++}@example.com`;
    const hour = 3_600_000;

    const registrant = (data: Record<string, unknown> = {}) =>
      prisma.user.create({
        data: {
          email: newEmail(),
          passwordHash: 'registrant-hash',
          hasLocalPassword: true,
          onboardingStatus: 'account_created',
          ...data,
        },
      });
    const codeFor = (userId: string, expiresInMs = hour) =>
      prisma.token.create({
        data: {
          userId,
          token: `${tag}-${randomUUID()}`,
          type: TokenType.VERIFICATION,
          expiresAt: new Date(Date.now() + expiresInMs),
        },
      });
    const verify = (
      user: { id: string; email: string },
      tokenId: string,
      provenPasswordHash: string | null = 'registrant-hash',
    ) =>
      repo.verifyRegistration({
        userId: user.id,
        email: user.email,
        tokenId,
        replacementPasswordHash: 'replacement-hash',
        provenPasswordHash,
      });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
      await prisma.$disconnect();
      await observer.$disconnect();
    });

    describe('reserveTokenAttempt', () => {
      it('admits exactly the attempt budget when requests race', async () => {
        const user = await registrant();
        const code = await codeFor(user.id);

        const results = await Promise.all(
          Array.from({ length: MAX_ATTEMPTS + 3 }, () =>
            repo.reserveTokenAttempt(code.id, new Date(), MAX_ATTEMPTS),
          ),
        );

        expect(results.filter(Boolean)).toHaveLength(MAX_ATTEMPTS);
        expect(
          await prisma.token.findUniqueOrThrow({ where: { id: code.id } }),
        ).toMatchObject({ failedAttempts: MAX_ATTEMPTS });
      });

      it('refuses an expired code without counting', async () => {
        const user = await registrant();
        const code = await codeFor(user.id, -1);

        expect(
          await repo.reserveTokenAttempt(code.id, new Date(), MAX_ATTEMPTS),
        ).toBe(false);
        expect(
          await prisma.token.findUniqueOrThrow({ where: { id: code.id } }),
        ).toMatchObject({ failedAttempts: 0 });
      });
    });

    describe('verifyRegistration', () => {
      it('verifies a v2 account, keeps its password and revokes footholds', async () => {
        const user = await registrant({
          googleId: `${tag}-g`,
          pinHash: 'registrant-pin',
          biometricsEnabled: true,
        });
        const code = await codeFor(user.id);
        await prisma.session.create({
          data: {
            userId: user.id,
            token: `${tag}-${randomUUID()}`,
            expiresAt: new Date(Date.now() + hour),
          },
        });
        await prisma.deviceToken.create({
          data: { userId: user.id, token: `${tag}-device`, platform: 'ios' },
        });

        expect(
          await verify(
            { id: user.id, email: user.email.toUpperCase() },
            code.id,
          ),
        ).toBe(true);

        expect(
          await prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
        ).toMatchObject({
          isEmailVerified: true,
          passwordHash: 'registrant-hash',
          hasLocalPassword: true,
          onboardingStatus: 'email_verified',
          googleId: null,
          pinHash: null,
          biometricsEnabled: false,
        });
        expect(await prisma.token.count({ where: { id: code.id } })).toBe(0);
        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
          0,
        );
        expect(
          await prisma.deviceToken.count({ where: { userId: user.id } }),
        ).toBe(0);
      });

      it('replaces the password when the verifier did not prove it', async () => {
        const user = await registrant();
        const code = await codeFor(user.id);

        expect(await verify(user, code.id, null)).toBe(true);
        expect(
          await prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
        ).toMatchObject({
          passwordHash: 'replacement-hash',
          hasLocalPassword: false,
        });
      });

      it('replaces the password when it changed after the verifier proved it', async () => {
        const user = await registrant();
        const code = await codeFor(user.id);

        expect(await verify(user, code.id, 'an-earlier-hash')).toBe(true);
        expect(
          await prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
        ).toMatchObject({
          passwordHash: 'replacement-hash',
          hasLocalPassword: false,
        });
      });

      it('lets only one of two racing requests use the code', async () => {
        const user = await registrant();
        const code = await codeFor(user.id);

        const results = await Promise.all([
          verify(user, code.id),
          verify(user, code.id),
        ]);

        expect(results.sort()).toEqual([false, true]);
      });

      it.each([
        ['verified', { isEmailVerified: true }],
        ['suspended', { isSuspended: true }],
        ['deleted', { isDeleted: true }],
      ])(
        'refuses a %s account and keeps the code and password',
        async (_label, state) => {
          const user = await registrant(state);
          const code = await codeFor(user.id);

          expect(await verify(user, code.id, null)).toBe(false);
          expect(await prisma.token.count({ where: { id: code.id } })).toBe(1);
          expect(
            await prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
          ).toMatchObject({ passwordHash: 'registrant-hash' });
        },
      );

      it('refuses when the email moved, an expired code, or another account code', async () => {
        const user = await registrant();
        const other = await registrant();
        const expired = await codeFor(user.id, -1);
        const othersCode = await codeFor(other.id);
        const code = await codeFor(user.id);

        expect(await verify({ id: user.id, email: newEmail() }, code.id)).toBe(
          false,
        );
        expect(await verify(user, expired.id)).toBe(false);
        expect(await verify(user, othersCode.id)).toBe(false);
        expect(
          await prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
        ).toMatchObject({ isEmailVerified: false });
        expect(await prisma.token.count({ where: { id: othersCode.id } })).toBe(
          1,
        );
      });

      it('waits for the voice-upload lock and then revokes a session created meanwhile', async () => {
        const user = await registrant();
        const code = await codeFor(user.id);
        let contender: Promise<boolean> = Promise.resolve(false);
        let settledWhileHeld = false;

        await prisma.$transaction(async (tx) => {
          const [{ pid }] = await tx.$queryRaw<
            { pid: number }[]
          >`SELECT pg_backend_pid() AS pid`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${user.id}`}))`;
          await (tx as unknown as PrismaClient).session.create({
            data: {
              userId: user.id,
              token: `${tag}-${randomUUID()}`,
              expiresAt: new Date(Date.now() + hour),
            },
          });
          let settled = false;
          contender = verify(user, code.id).finally(() => {
            settled = true;
          });
          contender.catch(() => undefined);
          await untilBlockedByOrSettled(
            observer,
            pid,
            contender,
            BLOCKED_WAIT_LIMIT_MS,
          );
          settledWhileHeld = settled;
        });

        expect(settledWhileHeld).toBe(false);
        await expect(contender).resolves.toBe(true);
        expect(await prisma.session.count({ where: { userId: user.id } })).toBe(
          0,
        );
      });
    });
  },
);
