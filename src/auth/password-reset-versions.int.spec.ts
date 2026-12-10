import { createHash, randomBytes } from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { Redis } from 'ioredis';
import { Server } from 'http';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { TokenType } from './dto/auth.dto';
import { GoogleAuthGuard } from './guards/google-auth.guard';
import { AUTH_REPOSITORY, PrismaAuthRepository } from './repositories';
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
import { AuthSessionGuard } from '@/shared/guards/auth.guard';
import { AuthThrottleGuard } from '@/shared/guards/auth-throttle.guard';
import { SuccessResponseInterceptor } from '@/shared/interceptors/success-response.interceptor';
import { scratchRedisEndpoint } from '@/shared/testing/scratch-redis';
import { PasswordResetV2Controller } from './password-reset-v2.controller';

const dbUrl = process.env.RESET_TOKENS_SCRATCH_DATABASE_URL;
const redisUrl = process.env.RESET_REDIS_SCRATCH_URL;
const d = dbUrl && redisUrl ? describe : describe.skip;

const run = randomBytes(6).toString('hex');
const domain = `rv${run}.test`;
const newPassword = 'N3wPassw0rd#';

d('password reset over API v1 and v2 (scratch DB and Redis)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let redis: Redis;
  let repository: PrismaAuthRepository;
  const issued: { email: string; resetToken: string }[] = [];
  let seq = 0;

  const http = () => request(app.getHttpServer() as Server);

  const newUser = async () => {
    seq += 1;
    const email = `parent${seq}@${domain}`;
    await prisma.user.create({
      data: { id: `rv-${run}-${seq}`, email, passwordHash: 'old-hash' },
    });
    return email;
  };

  const requestCode = async (version: 'v1' | 'v2', email: string) => {
    const before = issued.length;
    const res = await http()
      .post(`/api/${version}/auth/request-password-reset`)
      .send({ email });
    expect(res.status).toBe(200);
    expect(issued).toHaveLength(before + 1);
    return issued[issued.length - 1].resetToken;
  };

  const validate = (version: 'v1' | 'v2', email: string, token: string) =>
    http()
      .post(`/api/${version}/auth/validate-reset-token`)
      .send({ email, token });

  const reset = (version: 'v1' | 'v2', email: string, token: string) =>
    http()
      .post(`/api/${version}/auth/reset-password`)
      .send({ email, token, newPassword });

  const passwordChanged = async (email: string) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    return bcrypt.compare(newPassword, user.passwordHash);
  };

  const wrongCode = (code: string) =>
    code.replace(/\d$/, (last) => String((Number(last) + 1) % 10));

  beforeAll(async () => {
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
    const events = new EventEmitter2();
    events.on(
      'password.reset_requested',
      (event: { email: string; resetToken: string }) => issued.push(event),
    );

    repository = new PrismaAuthRepository(prisma as unknown as PrismaService);
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController, PasswordResetV2Controller],
      providers: [
        PasswordService,
        TokenService,
        { provide: JwtService, useValue: {} },
        {
          provide: AUTH_REPOSITORY,
          useValue: repository,
        },
        { provide: RedisService, useValue: { client: redis } },
        { provide: EventEmitter2, useValue: events },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'JWT_SECRET' ? `int-secret-${run}` : undefined,
          },
        },
        { provide: AuthService, useValue: {} },
        { provide: OAuthService, useValue: {} },
        { provide: OnboardingService, useValue: {} },
        { provide: EmailVerificationService, useValue: {} },
        { provide: AccountLinkingService, useValue: {} },
      ],
    })
      .overrideGuard(AuthThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(AuthSessionGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(GoogleAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    applyApiPrefix(app);
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalInterceptors(new SuccessResponseInterceptor());
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.user.deleteMany({ where: { email: { endsWith: domain } } });
      await prisma.$disconnect();
    }
    redis?.disconnect();
  });

  describe('v1, as mobile v1.0.0-v1.3.2 and web v1.2.0 call it', () => {
    it('emails a 6-digit code and answers the request in the v1.6.0 shape', async () => {
      const email = await newUser();

      const res = await http()
        .post('/api/v1/auth/request-password-reset')
        .send({ email });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        data: { message: 'Password reset token sent' },
      });
      expect(issued[issued.length - 1].email).toBe(email);
      expect(issued[issued.length - 1].resetToken).toMatch(/^\d{6}$/);
    });

    it('validates the 6-digit code and resets the password with it', async () => {
      const email = await newUser();
      const code = await requestCode('v1', email);

      const validated = await validate('v1', email, code);
      expect(validated.status).toBe(201);
      expect(validated.body).toMatchObject({
        success: true,
        data: { message: 'Valid reset token' },
      });

      const done = await reset('v1', email, code);
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({
        success: true,
        data: { message: 'Password has been reset successfully' },
      });
      expect(await passwordChanged(email)).toBe(true);
    });

    it('answers an unknown email with 200 so the clients move on to the code screen', async () => {
      const res = await http()
        .post('/api/v1/auth/request-password-reset')
        .send({ email: `nobody@${domain}` });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        data: { message: 'Password reset token sent' },
      });
    });

    it('burns the code after 5 wrong guesses', async () => {
      const email = await newUser();
      const code = await requestCode('v1', email);

      for (let i = 0; i < 5; i++) {
        const miss = await validate('v1', email, wrongCode(code));
        expect(miss.status).toBe(404);
        expect(miss.body).toMatchObject({
          success: false,
          message: 'Invalid reset token',
        });
      }

      expect((await validate('v1', email, code)).status).toBe(404);
      expect((await reset('v1', email, code)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });

    it('accepts a code that v1.6.0 issued before the deploy and stored under the unkeyed hash', async () => {
      const email = await newUser();
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      const code = '048213';
      await prisma.token.create({
        data: {
          userId: user.id,
          token: createHash('sha256').update(code).digest('hex'),
          type: TokenType.PASSWORD_RESET,
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });

      expect((await validate('v1', email, code)).status).toBe(201);
      expect((await reset('v1', email, code)).status).toBe(200);
      expect(await passwordChanged(email)).toBe(true);
      expect(await prisma.token.count({ where: { userId: user.id } })).toBe(0);
    });

    it('does not accept an expired code that v1.6.0 issued', async () => {
      const email = await newUser();
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      const code = '731904';
      await prisma.token.create({
        data: {
          userId: user.id,
          token: createHash('sha256').update(code).digest('hex'),
          type: TokenType.PASSWORD_RESET,
          expiresAt: new Date(Date.now() - 1000),
        },
      });

      expect((await validate('v1', email, code)).status).toBe(401);
      expect((await reset('v1', email, code)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });
  });

  describe('v2', () => {
    it('emails an 8-digit code, validates it and resets the password with it', async () => {
      const email = await newUser();
      const code = await requestCode('v2', email);
      expect(code).toMatch(/^\d{8}$/);

      const validated = await validate('v2', email, code);
      expect(validated.status).toBe(200);
      expect(validated.body).toMatchObject({
        success: true,
        data: { message: 'Valid reset token' },
      });

      const done = await reset('v2', email, code);
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({
        success: true,
        data: { message: 'Password has been reset successfully' },
      });
      expect(await passwordChanged(email)).toBe(true);
    });

    it('burns the code after 5 wrong guesses', async () => {
      const email = await newUser();
      const code = await requestCode('v2', email);

      for (let i = 0; i < 5; i++) {
        expect((await validate('v2', email, wrongCode(code))).status).toBe(404);
      }

      expect((await validate('v2', email, code)).status).toBe(404);
      expect((await reset('v2', email, code)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });

    it('does not accept a code that v1.6.0 issued', async () => {
      const email = await newUser();
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      const code = '559120';
      await prisma.token.create({
        data: {
          userId: user.id,
          token: createHash('sha256').update(code).digest('hex'),
          type: TokenType.PASSWORD_RESET,
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });

      expect((await validate('v2', email, code)).status).toBe(404);
      expect((await reset('v2', email, code)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });
  });

  describe('guess budget per account', () => {
    afterEach(() => jest.restoreAllMocks());

    const accountMisses = async (email: string) =>
      Number(
        (await redis.hget(
          `password-reset:account-misses:${createHash('sha256')
            .update(email)
            .digest('hex')}`,
          'misses',
        )) ?? 0,
      );

    it('refuses a fresh code once 10 wrong guesses were spent across earlier codes and both versions', async () => {
      const email = await newUser();
      const first = await requestCode('v1', email);
      for (let i = 0; i < 5; i++) {
        expect((await validate('v1', email, wrongCode(first))).status).toBe(
          404,
        );
      }
      const second = await requestCode('v2', email);
      for (let i = 0; i < 5; i++) {
        expect((await validate('v2', email, wrongCode(second))).status).toBe(
          404,
        );
      }
      const third = await requestCode('v1', email);

      const refused = await validate('v1', email, third);
      expect(refused.status).toBe(404);
      expect(refused.body).toMatchObject({
        success: false,
        message: 'Invalid reset token',
      });
      expect((await reset('v1', email, third)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });

    it('lets only 10 guesses of a concurrent burst reach the code and then refuses the right code', async () => {
      const email = await newUser();
      const code = await requestCode('v2', email);
      const lookups = jest.spyOn(repository, 'findTokenByHashedToken');

      const burst = await Promise.all(
        Array.from({ length: 15 }, () =>
          validate('v2', email, wrongCode(code)),
        ),
      );

      expect(burst.map((res) => res.status)).toEqual(Array(15).fill(404));
      expect(lookups).toHaveBeenCalledTimes(10);
      expect(await accountMisses(email)).toBe(10);
      expect((await validate('v2', email, code)).status).toBe(404);
      expect((await reset('v2', email, code)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });

    it('refuses the right code while wrong guesses in flight hold the rest of the budget, then records each of them', async () => {
      const email = await newUser();
      const code = await requestCode('v1', email);
      for (let i = 0; i < 4; i++) {
        expect((await validate('v1', email, wrongCode(code))).status).toBe(404);
      }

      const lookup = repository.findTokenByHashedToken.bind(repository);
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => (openGate = resolve));
      let gated = 0;
      const lookups = jest
        .spyOn(repository, 'findTokenByHashedToken')
        .mockImplementation(async (...args) => {
          if (gated < 6) {
            gated += 1;
            await gate;
          }
          return lookup(...args);
        });

      const wrong = Array.from({ length: 10 }, () =>
        validate('v1', email, wrongCode(code)).then((res) => res.status),
      );
      let settled!: PromiseSettledResult<number>[];
      try {
        const deadline = performance.now() + 2000;
        while (gated < 6 && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (gated < 6) {
          throw new Error(
            `Only ${gated} of 6 admitted wrong guesses reached the code lookup within 2s`,
          );
        }

        expect((await validate('v1', email, code)).status).toBe(404);
        expect(lookups).toHaveBeenCalledTimes(6);
      } finally {
        openGate();
        settled = await Promise.allSettled(wrong);
      }

      expect(settled).toEqual(
        Array(10).fill({ status: 'fulfilled', value: 404 }),
      );
      expect(lookups).toHaveBeenCalledTimes(12);
      expect(await accountMisses(email)).toBe(10);
      expect((await validate('v1', email, code)).status).toBe(404);
    });

    it('lets the owner reset after a few typos and starts the next reset with a full budget', async () => {
      const email = await newUser();
      const code = await requestCode('v1', email);
      for (let i = 0; i < 3; i++) {
        await validate('v1', email, wrongCode(code));
      }

      expect((await validate('v1', email, code)).status).toBe(201);
      expect((await reset('v1', email, code)).status).toBe(200);
      expect(await accountMisses(email)).toBe(0);
    });
  });

  describe('across versions', () => {
    it('rejects a v2 code on v1 and counts it as a wrong guess', async () => {
      const email = await newUser();
      const code = await requestCode('v2', email);

      expect((await validate('v1', email, code)).status).toBe(404);
      expect((await reset('v1', email, code)).status).toBe(404);
      for (let i = 0; i < 3; i++) {
        expect((await validate('v2', email, wrongCode(code))).status).toBe(404);
      }

      expect((await validate('v2', email, code)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });

    it('rejects a v1 code on v2 and counts it as a wrong guess', async () => {
      const email = await newUser();
      const code = await requestCode('v1', email);

      expect((await validate('v2', email, code)).status).toBe(404);
      expect((await reset('v2', email, code)).status).toBe(404);
      for (let i = 0; i < 3; i++) {
        expect((await validate('v1', email, wrongCode(code))).status).toBe(404);
      }

      expect((await validate('v1', email, code)).status).toBe(404);
      expect(await passwordChanged(email)).toBe(false);
    });

    it('keeps a v1 code usable on v1 after one rejected try on v2', async () => {
      const email = await newUser();
      const code = await requestCode('v1', email);

      expect((await validate('v2', email, code)).status).toBe(404);

      expect((await reset('v1', email, code)).status).toBe(200);
      expect(await passwordChanged(email)).toBe(true);
    });

    it('shares one issuance budget per email across both versions', async () => {
      const email = await newUser();
      const before = issued.length;

      for (const version of ['v1', 'v2', 'v1', 'v2', 'v1', 'v2'] as const) {
        const res = await http()
          .post(`/api/${version}/auth/request-password-reset`)
          .send({ email });
        expect(res.status).toBe(200);
      }

      expect(issued.length - before).toBe(5);
    });

    it('replaces a v1 code when a v2 code is requested for the same account', async () => {
      const email = await newUser();
      const first = await requestCode('v1', email);
      const second = await requestCode('v2', email);

      expect((await validate('v1', email, first)).status).toBe(404);
      expect((await reset('v2', email, second)).status).toBe(200);
    });
  });
});
