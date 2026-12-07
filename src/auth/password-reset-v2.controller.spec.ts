import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Server } from 'http';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleAuthGuard } from './guards/google-auth.guard';
import { PasswordResetV2Controller } from './password-reset-v2.controller';
import { AccountLinkingService } from './services/account-linking.service';
import { EmailVerificationService } from './services/email-verification.service';
import { OAuthService } from './services/oauth.service';
import { OnboardingService } from './services/onboarding.service';
import { PasswordService } from './services/password.service';
import { applyApiPrefix } from '@/shared/config/api-prefix';
import { throttleConfig } from '@/shared/config/throttle.config';
import { HttpExceptionFilter } from '@/shared/filters/http-exception.filter';
import { AuthSessionGuard } from '@/shared/guards/auth.guard';
import { AuthThrottleGuard } from '@/shared/guards/auth-throttle.guard';

const email = 'parent@example.com';
const newPassword = 'N3wPassw0rd#';

async function makeApp(throttling = false) {
  const passwordService = {
    requestPasswordReset: jest
      .fn()
      .mockResolvedValue({ message: 'Password reset token sent' }),
    validateResetToken: jest
      .fn()
      .mockResolvedValue({ message: 'Valid reset token' }),
    resetPassword: jest
      .fn()
      .mockResolvedValue({ message: 'Password has been reset successfully' }),
  };
  const builder = Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot({ throttlers: throttleConfig.throttlers }),
    ],
    controllers: [AuthController, PasswordResetV2Controller],
    providers: [
      ...(throttling ? [{ provide: APP_GUARD, useClass: ThrottlerGuard }] : []),
      { provide: PasswordService, useValue: passwordService },
      { provide: AuthService, useValue: {} },
      { provide: OAuthService, useValue: {} },
      { provide: OnboardingService, useValue: {} },
      { provide: EmailVerificationService, useValue: {} },
      { provide: AccountLinkingService, useValue: {} },
      { provide: ConfigService, useValue: { get: () => undefined } },
    ],
  })
    .overrideGuard(AuthSessionGuard)
    .useValue({ canActivate: () => true })
    .overrideGuard(GoogleAuthGuard)
    .useValue({ canActivate: () => true });
  const moduleRef = await (
    throttling
      ? builder
      : builder
          .overrideGuard(AuthThrottleGuard)
          .useValue({ canActivate: () => true })
  ).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  applyApiPrefix(app);
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.init();
  return { app, passwordService };
}

describe('password reset routes by API version', () => {
  describe('routing', () => {
    let ctx: Awaited<ReturnType<typeof makeApp>>;
    beforeAll(async () => (ctx = await makeApp()));
    afterAll(() => ctx.app.close());
    beforeEach(() => jest.clearAllMocks());

    const post = (path: string, body: object) =>
      request(ctx.app.getHttpServer() as Server)
        .post(path)
        .send(body);

    it.each([
      ['v1', 200],
      ['v2', 200],
    ] as const)(
      'sends a %s reset request to the service as that version',
      async (version, status) => {
        const res = await post(`/api/${version}/auth/request-password-reset`, {
          email,
        });

        expect(res.status).toBe(status);
        expect(res.body).toEqual({ message: 'Password reset token sent' });
        expect(ctx.passwordService.requestPasswordReset).toHaveBeenCalledWith(
          { email },
          expect.anything(),
          undefined,
          version,
        );
      },
    );

    it.each([
      ['v1', 201],
      ['v2', 200],
    ] as const)(
      'validates a %s code as that version, answering %i',
      async (version, status) => {
        const res = await post(`/api/${version}/auth/validate-reset-token`, {
          email,
          token: '123456',
        });

        expect(res.status).toBe(status);
        expect(res.body).toEqual({ message: 'Valid reset token' });
        expect(ctx.passwordService.validateResetToken).toHaveBeenCalledWith(
          '123456',
          email,
          { email, token: '123456' },
          version,
        );
      },
    );

    it.each(['v1', 'v2'] as const)(
      'resets with a %s code as that version',
      async (version) => {
        const res = await post(`/api/${version}/auth/reset-password`, {
          email,
          token: '123456',
          newPassword,
        });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          message: 'Password has been reset successfully',
        });
        expect(ctx.passwordService.resetPassword).toHaveBeenCalledWith(
          '123456',
          email,
          newPassword,
          { email, token: '123456', newPassword },
          expect.anything(),
          undefined,
          version,
        );
      },
    );

    it.each(['v1', 'v2'])(
      'rejects a weak new password on %s before reaching the service',
      async (version) => {
        const res = await post(`/api/${version}/auth/reset-password`, {
          email,
          token: '123456',
          newPassword: 'weak',
        });

        expect(res.status).toBe(400);
        expect(ctx.passwordService.resetPassword).not.toHaveBeenCalled();
      },
    );

    it.each([
      '/api/v1/api/v2/auth/reset-password',
      '/api/v2/auth/login',
      '/auth/reset-password',
    ])('does not expose %s', async (path) => {
      await post(path, { email, token: '123456', newPassword }).expect(404);
    });

    it('lists both versions of every reset route in the swagger document', () => {
      const doc = SwaggerModule.createDocument(
        ctx.app,
        new DocumentBuilder().build(),
      );

      expect(Object.keys(doc.paths)).toEqual(
        expect.arrayContaining(
          ['v1', 'v2'].flatMap((version) =>
            [
              'request-password-reset',
              'validate-reset-token',
              'reset-password',
            ].map((route) => `/api/${version}/auth/${route}`),
          ),
        ),
      );
    });
  });

  describe('swagger examples', () => {
    let doc: ReturnType<typeof SwaggerModule.createDocument>;
    beforeAll(async () => {
      const { app } = await makeApp();
      doc = SwaggerModule.createDocument(app, new DocumentBuilder().build());
      await app.close();
    });

    const tokenExample = (version: string, route: string) => {
      const body = doc.paths[`/api/${version}/auth/${route}`].post
        ?.requestBody as { content: Record<string, { schema: object }> };
      const ref = (
        body.content['application/json'].schema as { $ref: string }
      ).$ref.split('/')[3];
      const schema = doc.components!.schemas![ref] as {
        properties: { token: { example: string } };
      };
      return schema.properties.token.example;
    };

    it.each([
      ['v1', 'validate-reset-token', '123456'],
      ['v1', 'reset-password', '123456'],
      ['v2', 'validate-reset-token', '12345678'],
      ['v2', 'reset-password', '12345678'],
    ])('documents a %s %s code like %s', (version, route, example) => {
      expect(tokenExample(version, route)).toBe(example);
    });
  });

  describe('throttling', () => {
    const bodies: Record<string, object> = {
      'request-password-reset': { email },
      'validate-reset-token': { email, token: '123456' },
      'reset-password': { email, token: '123456', newPassword },
    };

    const admittedStatus: Record<string, number> = {
      'v1 validate-reset-token': 201,
    };

    const statuses = async (
      app: INestApplication,
      route: string,
      versions: string[],
    ) => {
      const seen: (number | 'admitted')[] = [];
      for (const version of versions) {
        const res = await request(app.getHttpServer() as Server)
          .post(`/api/${version}/auth/${route}`)
          .send(bodies[route]);
        const admitted =
          res.status === (admittedStatus[`${version} ${route}`] ?? 200);
        seen.push(admitted ? 'admitted' : res.status);
      }
      return seen;
    };

    it.each(Object.keys(bodies))(
      'allows 3 %s calls per email per minute on v2, as on v1',
      async (route) => {
        for (const version of ['v1', 'v2']) {
          const { app } = await makeApp(true);
          try {
            expect(
              await statuses(app, route, Array(5).fill(version) as string[]),
            ).toEqual(['admitted', 'admitted', 'admitted', 429, 429]);
          } finally {
            await app.close();
          }
        }
      },
    );

    it.each(Object.keys(bodies))(
      'counts %s calls on both versions against one budget per email',
      async (route) => {
        const { app } = await makeApp(true);
        try {
          expect(
            await statuses(app, route, ['v1', 'v2', 'v1', 'v2', 'v1']),
          ).toEqual(['admitted', 'admitted', 'admitted', 429, 429]);
        } finally {
          await app.close();
        }
      },
    );
  });
});
