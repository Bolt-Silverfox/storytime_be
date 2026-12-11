import { randomBytes } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import appleSigninAuth from 'apple-signin-auth';
import { OAuth2Client } from 'google-auth-library';
import { Redis } from 'ioredis';
import { Server } from 'http';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleAuthGuard } from './guards/google-auth.guard';
import {
  AUTH_REPOSITORY,
  PrismaAuthRepository,
  ProviderLinkSessionRevokedError,
} from './repositories';
import { AccountLinkingService } from './services/account-linking.service';
import { EmailVerificationService } from './services/email-verification.service';
import { OAuthService } from './services/oauth.service';
import { OnboardingService } from './services/onboarding.service';
import { PasswordService } from './services/password.service';
import { TokenService } from './services/token.service';
import { PrismaService } from '@/prisma/prisma.service';
import { RedisService } from '@/redis/redis.service';
import { applyApiPrefix } from '@/shared/config/api-prefix';
import { HttpExceptionFilter } from '@/shared/filters/http-exception.filter';
import { AuthThrottleGuard } from '@/shared/guards/auth-throttle.guard';
import { SuccessResponseInterceptor } from '@/shared/interceptors/success-response.interceptor';
import { scratchRedisEndpoint } from '@/shared/testing/scratch-redis';

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn(),
}));

jest.mock('apple-signin-auth', () => ({
  __esModule: true,
  default: { verifyIdToken: jest.fn() },
}));

const dbUrl = process.env.RESET_TOKENS_SCRATCH_DATABASE_URL;
const redisUrl = process.env.RESET_REDIS_SCRATCH_URL;
const d = dbUrl && redisUrl ? describe : describe.skip;

const run = randomBytes(6).toString('hex');
const domain = `ol${run}.test`;
const attackerPassword = 'Att4cker#pw';

type Session = { jwt: string; refreshToken: string };

d(
  'OAuth sign-in to an account someone else registered (scratch DB and Redis)',
  () => {
    let app: INestApplication;
    let prisma: PrismaClient;
    let redis: Redis;
    let seq = 0;
    const verifyGoogle = jest.fn();
    const verifyApple = appleSigninAuth.verifyIdToken as jest.Mock;

    const http = () => request(app.getHttpServer() as Server);
    const nextEmail = () => `victim${(seq += 1)}@${domain}`;

    const register = async (email: string): Promise<Session> => {
      const res = await http()
        .post('/api/v1/auth/register')
        .send({ email, password: attackerPassword, fullName: 'Eve Attacker' });
      expect(res.status).toBe(200);
      return res.body.data;
    };

    const passwordLogin = (email: string) =>
      http()
        .post('/api/v1/auth/login')
        .send({ email, password: attackerPassword });

    const refresh = (token: string) =>
      http().post('/api/v1/auth/refresh').send({ token });

    const authed = (jwt: string) =>
      http()
        .get('/api/v1/auth/linked-accounts')
        .set('Authorization', `Bearer ${jwt}`);

    const googleSignIn = (
      email: string,
      sub: string,
      emailVerified: boolean = true,
    ) => {
      verifyGoogle.mockResolvedValueOnce({
        getPayload: () => ({ sub, email, email_verified: emailVerified }),
      });
      return http().post('/api/v1/auth/google').send({ id_token: 'google' });
    };

    const appleSignIn = (email: string, sub: string) => {
      verifyApple.mockResolvedValueOnce({ sub, email, email_verified: 'true' });
      return http().post('/api/v1/auth/apple').send({ id_token: 'apple' });
    };

    const account = (email: string) =>
      prisma.user.findUniqueOrThrow({ where: { email } });

    beforeAll(async () => {
      (OAuth2Client as unknown as jest.Mock).mockImplementation(() => ({
        verifyIdToken: verifyGoogle,
      }));
      const endpoint = scratchRedisEndpoint(redisUrl!);
      redis = new Redis({
        host: endpoint.host,
        port: endpoint.port,
        db: endpoint.db,
        username: endpoint.username,
        password: endpoint.password,
      });
      prisma = new PrismaClient({ datasources: { db: { url: dbUrl! } } });
      await prisma.$connect();
      const config: Record<string, string> = {
        GOOGLE_CLIENT_ID: 'google-client',
        APPLE_CLIENT_ID: 'apple-client',
      };

      const moduleRef = await Test.createTestingModule({
        controllers: [AuthController],
        providers: [
          AuthService,
          OAuthService,
          OnboardingService,
          PasswordService,
          TokenService,
          AccountLinkingService,
          {
            provide: JwtService,
            useValue: new JwtService({ secret: `int-secret-${run}` }),
          },
          {
            provide: AUTH_REPOSITORY,
            useValue: new PrismaAuthRepository(
              prisma as unknown as PrismaService,
            ),
          },
          { provide: PrismaService, useValue: prisma },
          { provide: RedisService, useValue: { client: redis } },
          { provide: EventEmitter2, useValue: new EventEmitter2() },
          {
            provide: ConfigService,
            useValue: { get: (k: string) => config[k] },
          },
          {
            provide: EmailVerificationService,
            useValue: { sendEmailVerification: jest.fn() },
          },
        ],
      })
        .overrideGuard(AuthThrottleGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(GoogleAuthGuard)
        .useValue({ canActivate: () => true })
        .compile();

      app = moduleRef.createNestApplication();
      applyApiPrefix(app);
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          transform: true,
          transformOptions: { enableImplicitConversion: true },
        }),
      );
      app.useGlobalInterceptors(new SuccessResponseInterceptor());
      app.useGlobalFilters(new HttpExceptionFilter());
      await app.init();
    });

    afterAll(async () => {
      try {
        await app?.close();
        await prisma?.user.deleteMany({
          where: { email: { endsWith: domain } },
        });
      } finally {
        await prisma?.$disconnect();
        redis?.disconnect();
      }
    });

    it.each([
      ['Google', (email: string) => googleSignIn(email, `g-${email}`)],
      ['Apple', (email: string) => appleSignIn(email, `a-${email}`)],
    ])(
      'locks the pre-registering attacker out when the owner signs in with %s',
      async (_provider, ownerSignIn) => {
        const email = nextEmail();
        const attacker = await register(email);
        expect((await authed(attacker.jwt)).status).toBe(200);
        expect((await refresh(attacker.refreshToken)).status).toBe(201);

        const owner = await ownerSignIn(email);
        expect(owner.status).toBe(200);
        expect(owner.body.data.user.email).toBe(email);
        const ownerSession: Session = owner.body.data;

        expect((await passwordLogin(email)).status).toBe(400);
        expect((await refresh(attacker.refreshToken)).status).toBe(401);
        expect((await authed(attacker.jwt)).status).toBe(401);

        expect((await authed(ownerSession.jwt)).status).toBe(200);
        expect((await refresh(ownerSession.refreshToken)).status).toBe(201);
        const stored = await account(email);
        expect(stored.isEmailVerified).toBe(true);
        expect(stored.hasLocalPassword).toBe(false);
      },
    );

    it('drops the PIN and push device tokens the attacker set before the owner linked', async () => {
      const email = nextEmail();
      await register(email);
      const { id } = await account(email);
      await prisma.user.update({
        where: { id },
        data: { pinHash: 'attacker' },
      });
      await prisma.deviceToken.create({
        data: { userId: id, token: `fcm-${run}-${seq}`, platform: 'android' },
      });

      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

      expect((await account(email)).pinHash).toBeNull();
      expect(await prisma.deviceToken.count({ where: { userId: id } })).toBe(0);
    });

    it("unlinks the attacker's own Google when the owner links Apple", async () => {
      const email = nextEmail();
      const attacker = await register(email);
      const eve = { email: `eve${seq}@${domain}`, sub: `g-eve-${run}-${seq}` };
      verifyGoogle.mockResolvedValueOnce({
        getPayload: () => ({ sub: eve.sub, email: eve.email }),
      });
      const linked = await http()
        .post('/api/v1/auth/link/google')
        .set('Authorization', `Bearer ${attacker.jwt}`)
        .send({ id_token: 'google' });
      expect(linked.status).toBe(200);

      expect((await appleSignIn(email, `a-${email}`)).status).toBe(200);

      const stored = await account(email);
      expect(stored.appleId).toBe(`a-${email}`);
      expect(stored.googleId).toBeNull();
      const eveSignIn = await googleSignIn(eve.email, eve.sub);
      expect(eveSignIn.status).toBe(200);
      expect(eveSignIn.body.data.user.email).toBe(eve.email);
    });

    it('refuses a session-authorised link that waited out an owner takeover revoking its session', async () => {
      const email = nextEmail();
      const attacker = await register(email);
      const { id } = await account(email);
      const sessionId = new JwtService({ secret: `int-secret-${run}` }).decode<{
        authSessionId: string;
      }>(attacker.jwt).authSessionId;
      const repository = new PrismaAuthRepository(
        prisma as unknown as PrismaService,
      );
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const rowLocked = new Promise<void>((resolve) => (locked = resolve));
      const takeover = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
          locked();
          await gate;
          await tx.session.deleteMany({ where: { userId: id } });
        },
        { timeout: 15_000 },
      );
      await rowLocked;

      const link = repository.linkGoogleAccountIfUnset(id, `g-late-${run}`, {
        sessionId,
      });
      const outcome = link.then(
        () => 'linked',
        (error: unknown) => error,
      );
      const deadline = performance.now() + 5_000;
      while (performance.now() < deadline) {
        const [{ waiting }] = await prisma.$queryRaw<{ waiting: bigint }[]>`
          SELECT count(*) AS waiting FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()`;
        if (waiting > 0n) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      release();
      await takeover;

      expect(await outcome).toBeInstanceOf(ProviderLinkSessionRevokedError);
      expect((await account(email)).googleId).toBeNull();
    });

    it('neither links nor verifies the account when Google reports the email unverified', async () => {
      const email = nextEmail();
      const attacker = await register(email);

      const res = await googleSignIn(email, `g-${email}`, false);

      expect(res.status).toBe(401);
      const stored = await account(email);
      expect(stored.googleId).toBeNull();
      expect(stored.isEmailVerified).toBe(false);
      expect((await refresh(attacker.refreshToken)).status).toBe(201);
    });

    it('keeps the password and other sessions of an already verified account', async () => {
      const email = nextEmail();
      const first = await register(email);
      await prisma.user.update({
        where: { email },
        data: { isEmailVerified: true },
      });

      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

      expect((await passwordLogin(email)).status).toBe(200);
      expect((await refresh(first.refreshToken)).status).toBe(201);
      expect((await authed(first.jwt)).status).toBe(200);
    });
  },
);
