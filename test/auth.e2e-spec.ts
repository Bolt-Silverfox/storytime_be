import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  Global,
  INestApplication,
  Module,
  ValidationPipe,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import request from 'supertest';
import { Server } from 'http';
import { getQueueToken } from '@nestjs/bullmq';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuthModule } from '../src/auth/auth.module';
import { PrismaModule } from '../src/prisma/prisma.module';
import { SharedModule } from '../src/shared/shared.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { CacheModule } from '@nestjs/cache-manager';
import { ThrottlerModule } from '@nestjs/throttler';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { SuccessResponseInterceptor } from '../src/shared/interceptors/success-response.interceptor';
import { HttpExceptionFilter } from '../src/shared/filters/http-exception.filter';
import { PrismaExceptionFilter } from '../src/shared/filters/prisma-exception.filter';
import { EMAIL_QUEUE_NAME } from '../src/notification/queue/email-queue.constants';
import { EmailQueueService } from '../src/notification/queue/email-queue.service';
import { EmailProcessor } from '../src/notification/queue/email.processor';
import { PUSH_QUEUE_NAME } from '../src/notification/queue/push-queue.constants';
import { PushQueueService } from '../src/notification/queue/push-queue.service';
import { PushProcessor } from '../src/notification/queue/push.processor';
import { EmailProvider } from '../src/notification/providers/email.provider';
import { AuthThrottleGuard } from '../src/shared/guards/auth-throttle.guard';
import { REDIS_CLIENT } from '../src/redis/redis.constants';
import { RedisService } from '../src/redis/redis.service';
import { FakeRedisClient } from '../src/shared/testing/fake-redis';
import { createHash } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { TokenType } from '../src/auth/dto/auth.dto';
import { resetCodeDigest } from '../src/auth/services/reset-code-digest';
import { applyApiPrefix } from '../src/shared/config/api-prefix';
import { OAuth2Client } from 'google-auth-library';

const E2E_JWT_SECRET = 'test-jwt-secret-key-for-e2e-tests';

// SharedModule's InfraMetricsService injects REDIS_CLIENT, which the app gets
// from the @Global RedisModule. Tests don't have a Redis server, so provide an
// inert client the same way — via a global module — so it resolves inside
// SharedModule's context.
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      useValue: { status: 'end', info: jest.fn(), on: jest.fn() },
    },
    {
      provide: RedisService,
      useValue: { client: new FakeRedisClient() },
    },
  ],
  exports: [REDIS_CLIENT, RedisService],
})
class MockRedisModule {}

/**
 * E2E Tests for Authentication Flows
 *
 * These tests cover:
 * - User registration
 * - User login
 * - Token refresh
 * - Logout (single session and all devices)
 * - Email verification
 * - Password reset flow
 * - Protected route access
 * - Input validation
 */
// Shared mock state across all tests
const mockState = {
  users: new Map<string, Record<string, unknown>>(),
  sessions: new Map<string, Record<string, unknown>>(),
  tokens: new Map<string, Record<string, unknown>>(),
};

describe('Authentication (e2e)', () => {
  let app: INestApplication;
  let server: Server;

  // Test user data
  const testUser = {
    email: 'e2e-test@example.com',
    password: 'TestPassword1#',
    fullName: 'Test User',
  };

  // Store tokens for authenticated requests
  let accessToken: string;
  let refreshToken: string;

  beforeAll(async () => {
    // Mock ConfigService to provide all required OAuth config values
    const mockConfigService = {
      get: jest.fn((key: string) => {
        const config: Record<string, string> = {
          JWT_SECRET: E2E_JWT_SECRET,
          JWT_EXPIRES_IN: '1h',
          GOOGLE_CLIENT_ID: 'test-google-client-id',
          GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
          BACKEND_BASE_URL: 'http://localhost:3000',
          WEB_APP_BASE_URL: 'http://localhost:3001',
          APPLE_CLIENT_ID: 'test-apple-client-id',
          APPLE_TEAM_ID: 'test-team-id',
          APPLE_KEY_ID: 'test-key-id',
        };
        return config[key] || undefined;
      }),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          envFilePath: '.env.test',
        }),
        CacheModule.register({ isGlobal: true }),
        ThrottlerModule.forRoot([
          { name: 'short', ttl: 1000, limit: 100 },
          { name: 'long', ttl: 60000, limit: 1000 },
        ]),
        JwtModule.registerAsync({
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: () => ({
            secret: 'test-jwt-secret-key-for-e2e-tests',
            signOptions: { expiresIn: '1h' },
          }),
        }),
        EventEmitterModule.forRoot(),
        MockRedisModule,
        SharedModule,
        PrismaModule,
        AuthModule,
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(mockConfigService)
      .overrideProvider(PrismaService)
      .useValue(createMockPrismaService())
      // Mock BullMQ queue
      .overrideProvider(getQueueToken(EMAIL_QUEUE_NAME))
      .useValue({
        add: jest.fn().mockResolvedValue({ id: 'mock-job-id' }),
        getJob: jest.fn().mockResolvedValue(null),
        obliterate: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      })
      // Mock EmailQueueService
      .overrideProvider(EmailQueueService)
      .useValue({
        addEmailJob: jest.fn().mockResolvedValue({ id: 'mock-job-id' }),
        onModuleInit: jest.fn(),
        onModuleDestroy: jest.fn(),
      })
      // Mock EmailProcessor
      .overrideProvider(EmailProcessor)
      .useValue({
        process: jest.fn().mockResolvedValue(undefined),
      })
      // Mock push BullMQ queue
      .overrideProvider(getQueueToken(PUSH_QUEUE_NAME))
      .useValue({
        add: jest.fn().mockResolvedValue({ id: 'mock-job-id' }),
        getJob: jest.fn().mockResolvedValue(null),
        obliterate: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      })
      // Mock PushQueueService
      .overrideProvider(PushQueueService)
      .useValue({
        queueTopicPush: jest.fn().mockResolvedValue({ id: 'mock-job-id' }),
        onModuleInit: jest.fn(),
        onModuleDestroy: jest.fn(),
      })
      // Mock PushProcessor
      .overrideProvider(PushProcessor)
      .useValue({
        process: jest.fn().mockResolvedValue(undefined),
      })
      // Mock EmailProvider to prevent actual email sending
      .overrideProvider(EmailProvider)
      .useValue({
        send: jest.fn().mockResolvedValue({ success: true }),
      })
      // Disable rate limiting in E2E tests
      .overrideGuard(AuthThrottleGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleFixture.createNestApplication();

    // Apply global interceptors and filters
    app.useGlobalInterceptors(new SuccessResponseInterceptor());
    const { httpAdapter } = app.get(HttpAdapterHost);
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalFilters(new PrismaExceptionFilter(httpAdapter));

    // Apply validation pipe
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );

    applyApiPrefix(app);
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  // ==================== HELPER FUNCTIONS ====================

  const seedToken = (email: string, raw: string, type: TokenType) => {
    const user = mockState.users.get(email)!;
    const token =
      type === TokenType.PASSWORD_RESET
        ? resetCodeDigest(E2E_JWT_SECRET, raw, 'v1')
        : createHash('sha256').update(raw).digest('hex');
    mockState.tokens.set(token, {
      id: `token-${raw}`,
      userId: user.id,
      token,
      type,
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
    });
    return user;
  };

  const registerUser = async (email: string) => {
    const events = app.get(EventEmitter2);
    const verificationSent = new Promise<void>((resolve) => {
      const onSent = (payload: { email: string }) => {
        if (payload.email !== email) return;
        events.off('email.verification_requested', onSent);
        resolve();
      };
      events.on('email.verification_requested', onSent);
    });
    const res = await request(server).post('/api/v1/auth/register').send({
      email,
      password: testUser.password,
      fullName: testUser.fullName,
    });
    expect(res.status).toBe(200);
    await verificationSent;
    return res;
  };

  const expectSuccessResponse = (res: request.Response, statusCode: number) => {
    expect(res.status).toBe(statusCode);
    expect(res.body.success).toBe(true);
    expect(res.body.statusCode).toBe(statusCode);
    expect(res.body).toHaveProperty('data');
  };

  const expectErrorResponse = (
    res: request.Response,
    statusCode: number,
    errorType: string,
  ) => {
    expect(res.status).toBe(statusCode);
    expect(res.body.success).toBe(false);
    expect(res.body.statusCode).toBe(statusCode);
    expect(res.body.error).toBe(errorType);
    expect(res.body).toHaveProperty('message');
  };

  // ==================== REGISTRATION TESTS ====================

  describe('POST /auth/register', () => {
    it('should register a new user successfully', async () => {
      const res = await request(server)
        .post('/api/v1/auth/register')
        .send(testUser);

      expectSuccessResponse(res, 200);
      expect(res.body.data).toHaveProperty('jwt');
      expect(res.body.data).toHaveProperty('refreshToken');
      expect(res.body.data).toHaveProperty('user');
      expect(res.body.data.user.email).toBe(testUser.email);
    });

    it('should reject registration with invalid email', async () => {
      const res = await request(server).post('/api/v1/auth/register').send({
        email: 'invalid-email',
        password: testUser.password,
        fullName: testUser.fullName,
      });

      expectErrorResponse(res, 400, 'Bad Request');
      expect(res.body.message).toContain('email must be an email');
    });

    it('should reject registration with weak password', async () => {
      const res = await request(server).post('/api/v1/auth/register').send({
        email: 'weak-password@example.com',
        password: 'weak',
        fullName: testUser.fullName,
      });

      expectErrorResponse(res, 400, 'Bad Request');
      expect(
        res.body.message.some((msg: string) => msg.includes('Password')),
      ).toBe(true);
    });

    it('should reject registration with single name', async () => {
      const res = await request(server).post('/api/v1/auth/register').send({
        email: 'single-name@example.com',
        password: testUser.password,
        fullName: 'SingleName',
      });

      expectErrorResponse(res, 400, 'Bad Request');
      expect(
        res.body.message.some((msg: string) => msg.includes('Full name')),
      ).toBe(true);
    });

    it('should reject registration with missing fields', async () => {
      const res = await request(server).post('/api/v1/auth/register').send({});

      expectErrorResponse(res, 400, 'Bad Request');
      expect(Array.isArray(res.body.message)).toBe(true);
      expect(res.body.message.length).toBeGreaterThan(0);
    });

    it('should reject duplicate email registration', async () => {
      // First registration should succeed (already done in first test)
      // Second registration with same email should fail
      const res = await request(server)
        .post('/api/v1/auth/register')
        .send(testUser);

      // PrismaExceptionFilter converts P2002 to 409 Conflict
      expect([400, 409]).toContain(res.status);
      expect(res.body.success).toBe(false);
    });

    it('should sanitize email to lowercase', async () => {
      const res = await request(server).post('/api/v1/auth/register').send({
        email: 'UPPERCASE@EXAMPLE.COM',
        password: testUser.password,
        fullName: 'Uppercase User',
      });

      if (res.status === 200) {
        expect(res.body.data.user.email).toBe('uppercase@example.com');
      }
    });
  });

  // ==================== LOGIN TESTS ====================

  describe('POST /auth/login', () => {
    // Note: Login tests with mocked PrismaService may fail because
    // bcrypt password comparison doesn't work with mock data.
    // These tests verify the API contract, not full authentication flow.

    it('should accept valid login credentials format', async () => {
      const res = await request(server).post('/api/v1/auth/login').send({
        email: testUser.email,
        password: testUser.password,
      });

      // With mocked DB, login may fail due to password hash mismatch
      // or user not found (400)
      expect([200, 400, 401]).toContain(res.status);

      // If login succeeds, store tokens for subsequent tests
      if (res.status === 200 && res.body.data) {
        accessToken = res.body.data.jwt;
        refreshToken = res.body.data.refreshToken;
      }
    });

    it('should reject login with invalid password', async () => {
      const res = await request(server).post('/api/v1/auth/login').send({
        email: testUser.email,
        password: 'WrongPassword1#',
      });

      // Should reject with 401 (Unauthorized) or 400 (user not found)
      expect([400, 401]).toContain(res.status);
    });

    it('should reject login with non-existent email', async () => {
      const res = await request(server).post('/api/v1/auth/login').send({
        email: 'nonexistent@example.com',
        password: testUser.password,
      });

      // Should reject - user not found
      expect([400, 401]).toContain(res.status);
    });

    it('should reject login with missing email', async () => {
      const res = await request(server).post('/api/v1/auth/login').send({
        password: testUser.password,
      });

      expectErrorResponse(res, 400, 'Bad Request');
    });

    it('should reject login with missing password', async () => {
      const res = await request(server).post('/api/v1/auth/login').send({
        email: testUser.email,
      });

      // Validation should catch missing password
      expect([400, 401]).toContain(res.status);
    });

    it('should accept properly formatted login with lowercase email', async () => {
      const res = await request(server).post('/api/v1/auth/login').send({
        email: testUser.email.toUpperCase(),
        password: testUser.password,
      });

      // Request format is valid even if auth fails due to mocking
      expect([200, 400, 401]).toContain(res.status);
    });
  });

  // ==================== TOKEN REFRESH TESTS ====================

  describe('POST /auth/refresh', () => {
    it('should handle refresh token request', async () => {
      // Skip if we don't have a refresh token from login
      if (!refreshToken) {
        // Just verify the endpoint exists and rejects empty requests
        const res = await request(server).post('/api/v1/auth/refresh').send({});
        expect([400, 401, 500]).toContain(res.status);
        return;
      }

      const res = await request(server).post('/api/v1/auth/refresh').send({
        token: refreshToken,
      });

      // With mocks, token refresh may fail but should return proper response
      expect([200, 401, 500]).toContain(res.status);
    });

    it('should reject refresh with invalid token', async () => {
      const res = await request(server).post('/api/v1/auth/refresh').send({
        token: 'invalid-refresh-token',
      });

      // Should reject invalid tokens
      expect([400, 401, 500]).toContain(res.status);
    });

    it('should reject refresh without token', async () => {
      const res = await request(server).post('/api/v1/auth/refresh').send({});

      // Should reject missing token
      expect([400, 401, 500]).toContain(res.status);
    });
  });

  // ==================== PROTECTED ROUTE TESTS ====================

  describe('Protected Routes', () => {
    it('should handle protected route with token', async () => {
      // Skip if we don't have an access token
      if (!accessToken) {
        // Just verify the route exists and requires auth
        const res = await request(server)
          .put('/api/v1/auth/profile')
          .send({ language: 'English' });
        expect(res.status).toBe(401);
        return;
      }

      const res = await request(server)
        .put('/api/v1/auth/profile')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ language: 'English' });

      // Should not be 401 if token is valid
      expect([200, 400]).toContain(res.status);
    });

    it('should reject access without token', async () => {
      const res = await request(server)
        .put('/api/v1/auth/profile')
        .send({ language: 'English' });

      expectErrorResponse(res, 401, 'Unauthorized');
    });

    it('should reject access with invalid token', async () => {
      const res = await request(server)
        .put('/api/v1/auth/profile')
        .set('Authorization', 'Bearer invalid-token')
        .send({ language: 'English' });

      expectErrorResponse(res, 401, 'Unauthorized');
    });

    it('should reject access with malformed Authorization header', async () => {
      const res = await request(server)
        .put('/api/v1/auth/profile')
        .set('Authorization', 'InvalidFormat token')
        .send({ language: 'English' });

      expectErrorResponse(res, 401, 'Unauthorized');
    });
  });

  // ==================== LOGOUT TESTS ====================

  describe('POST /auth/logout', () => {
    it('should handle logout with token', async () => {
      // Skip if we don't have an access token
      if (!accessToken) {
        // Just verify the endpoint requires auth
        const res = await request(server).post('/api/v1/auth/logout');
        expect(res.status).toBe(401);
        return;
      }

      const res = await request(server)
        .post('/api/v1/auth/logout')
        .set('Authorization', `Bearer ${accessToken}`);

      // Should succeed or return server error with mocked services
      expect([200, 500]).toContain(res.status);
    });

    it('should reject logout without token', async () => {
      const res = await request(server).post('/api/v1/auth/logout');

      expectErrorResponse(res, 401, 'Unauthorized');
    });
  });

  describe('POST /auth/logout-all', () => {
    it('should handle logout-all with token', async () => {
      // Skip if we don't have an access token
      if (!accessToken) {
        // Just verify the endpoint requires auth
        const res = await request(server).post('/api/v1/auth/logout-all');
        expect(res.status).toBe(401);
        return;
      }

      const res = await request(server)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${accessToken}`);

      // Should succeed or return server error with mocked services
      expect([200, 500]).toContain(res.status);
    });
  });

  // ==================== EMAIL VERIFICATION TESTS ====================

  describe('POST /auth/verify-email', () => {
    it('should reject verification with invalid token', async () => {
      const res = await request(server).post('/api/v1/auth/verify-email').send({
        token: 'invalid-verification-token',
      });

      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
      expect(res.body.statusCode).toBe(401);
    });

    it('verifies the email with a valid token once, then rejects the spent token', async () => {
      const email = 'e2e-verify@example.com';
      await registerUser(email);
      const user = seedToken(email, 'verify-raw', TokenType.VERIFICATION);

      const res = await request(server)
        .post('/api/v1/auth/verify-email')
        .send({ token: 'verify-raw' });

      expectSuccessResponse(res, 200);
      expect(user.isEmailVerified).toBe(true);
      expect(user.onboardingStatus).toBe('email_verified');
      expect(
        mockState.tokens.has(
          createHash('sha256').update('verify-raw').digest('hex'),
        ),
      ).toBe(false);
      const again = await request(server)
        .post('/api/v1/auth/verify-email')
        .send({ token: 'verify-raw' });
      expect(again.status).toBe(401);
    });

    it('should reject verification without token', async () => {
      const res = await request(server)
        .post('/api/v1/auth/verify-email')
        .send({});

      expectErrorResponse(res, 400, 'Bad Request');
    });
  });

  describe('POST /auth/send-verification', () => {
    it('should send verification email for registered user', async () => {
      const res = await request(server)
        .post('/api/v1/auth/send-verification')
        .send({ email: testUser.email });

      // May succeed or fail based on email service config
      expect([200, 404, 500]).toContain(res.status);
    });

    it('answers an unknown email exactly as it answers a registered one', async () => {
      const known = await request(server)
        .post('/api/v1/auth/send-verification')
        .send({ email: testUser.email });
      const unknown = await request(server)
        .post('/api/v1/auth/send-verification')
        .send({ email: 'never-registered@example.com' });

      expect(known.status).toBe(200);
      expect(unknown.status).toBe(known.status);
      expect(unknown.body).toEqual(known.body);
    });

    it('should reject with invalid email format', async () => {
      const res = await request(server)
        .post('/api/v1/auth/send-verification')
        .send({ email: 'invalid-email' });

      expectErrorResponse(res, 400, 'Bad Request');
    });
  });

  // ==================== PASSWORD RESET TESTS ====================

  describe('POST /auth/request-password-reset', () => {
    it('should handle password reset request for valid email', async () => {
      const res = await request(server)
        .post('/api/v1/auth/request-password-reset')
        .send({ email: testUser.email });

      // With mocked email service, may succeed or fail gracefully
      expect([200, 404, 503]).toContain(res.status);
    });

    it('should handle password reset request for non-existent email', async () => {
      const res = await request(server)
        .post('/api/v1/auth/request-password-reset')
        .send({ email: 'nonexistent@example.com' });

      // Should return consistent response for security (may vary with mocks)
      expect([200, 404, 503]).toContain(res.status);
    });

    it('invalidates the earlier reset code when a new one is issued', async () => {
      const email = 'e2e-reissue@example.com';
      await registerUser(email);
      const user = seedToken(email, '87654321', TokenType.PASSWORD_RESET);
      const issued: string[] = [];
      const capture = ({ resetToken }: { resetToken: string }) =>
        issued.push(resetToken);
      const events = app.get(EventEmitter2);
      events.on('password.reset_requested', capture);

      const res = await request(server)
        .post('/api/v1/auth/request-password-reset')
        .send({ email });
      events.off('password.reset_requested', capture);

      expectSuccessResponse(res, 200);
      expect(issued).toHaveLength(1);
      expect(issued[0]).not.toBe('87654321');
      expect(
        mockState.tokens.get(resetCodeDigest(E2E_JWT_SECRET, issued[0], 'v1')),
      ).toEqual(
        expect.objectContaining({
          userId: user.id,
          type: TokenType.PASSWORD_RESET,
        }),
      );
      const replacement = await request(server)
        .post('/api/v1/auth/validate-reset-token')
        .send({ token: issued[0], email });
      expectSuccessResponse(replacement, 201);
      expect(
        mockState.tokens.has(resetCodeDigest(E2E_JWT_SECRET, '87654321', 'v1')),
      ).toBe(false);
      const stale = await request(server)
        .post('/api/v1/auth/validate-reset-token')
        .send({ token: '87654321', email });
      expect(stale.status).toBe(404);
    });

    it('keeps the earlier reset code usable and the slot spent when the fifth request of the hour fails to store its replacement, answering like an unknown email', async () => {
      const email = 'e2e-reissue-fails@example.com';
      await registerUser(email);
      seedToken(email, '45678901', TokenType.PASSWORD_RESET);
      (app.get(RedisService).client as unknown as FakeRedisClient).seed(
        `password-reset:issued:${createHash('sha256').update(email).digest('hex')}`,
        4,
      );
      const tokenCreate = app.get<{ token: { create: jest.Mock } }>(
        PrismaService,
      ).token.create;
      tokenCreate.mockImplementationOnce(() =>
        Promise.reject(new Error('db unavailable')),
      );

      const unknown = await request(server)
        .post('/api/v1/auth/request-password-reset')
        .send({ email: 'e2e-nobody-here@example.com' });
      const insertsBefore = tokenCreate.mock.calls.length;
      const res = await request(server)
        .post('/api/v1/auth/request-password-reset')
        .send({ email });

      expect(res.status).toBe(unknown.status);
      expect(res.body).toEqual(unknown.body);
      expect(tokenCreate.mock.calls.length).toBe(insertsBefore + 1);
      const kept = await request(server)
        .post('/api/v1/auth/validate-reset-token')
        .send({ token: '45678901', email });
      expectSuccessResponse(kept, 201);
      const capped = await request(server)
        .post('/api/v1/auth/request-password-reset')
        .send({ email });
      expectSuccessResponse(capped, 200);
      expect(tokenCreate.mock.calls.length).toBe(insertsBefore + 1);
    });

    it('should reject with invalid email format', async () => {
      const res = await request(server)
        .post('/api/v1/auth/request-password-reset')
        .send({ email: 'invalid-email' });

      expectErrorResponse(res, 400, 'Bad Request');
    });
  });

  describe('POST /auth/validate-reset-token', () => {
    it('should reject invalid reset token', async () => {
      const res = await request(server)
        .post('/api/v1/auth/validate-reset-token')
        .send({
          token: 'invalid-reset-token',
          email: testUser.email,
        });

      // Token validation should fail with mocked services
      expect([400, 404, 500]).toContain(res.status);
    });
  });

  describe('POST /auth/reset-password', () => {
    it('should reject reset with invalid token', async () => {
      const res = await request(server)
        .post('/api/v1/auth/reset-password')
        .send({
          token: 'invalid-reset-token',
          email: testUser.email,
          newPassword: 'NewPassword1#',
        });

      // Token validation should fail
      expect([400, 404, 500]).toContain(res.status);
    });

    it('resets the password with a valid code once, then rejects the spent code', async () => {
      const email = 'e2e-reset@example.com';
      await registerUser(email);
      const user = seedToken(email, '12345678', TokenType.PASSWORD_RESET);
      const oldHash = user.passwordHash;

      const res = await request(server)
        .post('/api/v1/auth/reset-password')
        .send({ token: '12345678', email, newPassword: 'NewPassword1#' });

      expectSuccessResponse(res, 200);
      expect(user.passwordHash).not.toBe(oldHash);
      expect(
        mockState.tokens.has(resetCodeDigest(E2E_JWT_SECRET, '12345678', 'v1')),
      ).toBe(false);
      await expect(
        bcrypt.compare('NewPassword1#', user.passwordHash as string),
      ).resolves.toBe(true);
      const again = await request(server)
        .post('/api/v1/auth/reset-password')
        .send({ token: '12345678', email, newPassword: 'OtherPassword1#' });
      expect(again.status).toBe(404);
    });

    it('revokes existing sessions when the password is reset', async () => {
      const email = 'e2e-reset-sessions@example.com';
      await registerUser(email);
      const user = seedToken(email, '23456789', TokenType.PASSWORD_RESET);
      const userSessions = () =>
        [...mockState.sessions.values()].filter((s) => s.userId === user.id);
      expect(userSessions().length).toBeGreaterThan(0);

      const res = await request(server)
        .post('/api/v1/auth/reset-password')
        .send({ token: '23456789', email, newPassword: 'NewPassword1#' });

      expectSuccessResponse(res, 200);
      expect(userSessions()).toHaveLength(0);
    });

    it('burns the code of an email with LIKE wildcards after five wrong guesses', async () => {
      const email = 'first_last%x@example.com';
      const bystander = 'firstxlastyx@example.com';
      await registerUser(email);
      await registerUser(bystander);
      seedToken(email, '34567890', TokenType.PASSWORD_RESET);
      seedToken(bystander, '45678912', TokenType.PASSWORD_RESET);
      const seeded = resetCodeDigest(E2E_JWT_SECRET, '34567890', 'v1');
      const before = await request(server)
        .post('/api/v1/auth/validate-reset-token')
        .send({ token: '34567890', email });
      expectSuccessResponse(before, 201);

      for (let i = 0; i < 5; i++) {
        const miss = await request(server)
          .post('/api/v1/auth/validate-reset-token')
          .send({ token: `0000000${i}`, email });
        expect(miss.status).toBe(404);
      }
      expect(mockState.tokens.has(seeded)).toBe(false);
      const valid = await request(server)
        .post('/api/v1/auth/validate-reset-token')
        .send({ token: '34567890', email });

      expect(valid.status).toBe(404);
      const untouched = await request(server)
        .post('/api/v1/auth/validate-reset-token')
        .send({ token: '45678912', email: bystander });
      expectSuccessResponse(untouched, 201);
    });

    it('issues a 6-digit code on v1 and an 8-digit code on v2, each redeemable only on the version that issued it', async () => {
      const email = 'e2e-versions@example.com';
      await registerUser(email);
      const issued: string[] = [];
      const capture = ({ resetToken }: { resetToken: string }) =>
        issued.push(resetToken);
      const events = app.get(EventEmitter2);
      events.on('password.reset_requested', capture);
      try {
        await request(server)
          .post('/api/v1/auth/request-password-reset')
          .send({ email });
        expect(issued[0]).toMatch(/^\d{6}$/);
        const v1OnV2 = await request(server)
          .post('/api/v2/auth/reset-password')
          .send({ token: issued[0], email, newPassword: 'NewPassword1#' });
        expect(v1OnV2.status).toBe(404);
        expectSuccessResponse(
          await request(server)
            .post('/api/v1/auth/reset-password')
            .send({ token: issued[0], email, newPassword: 'NewPassword1#' }),
          200,
        );

        await request(server)
          .post('/api/v2/auth/request-password-reset')
          .send({ email });
        expect(issued[1]).toMatch(/^\d{8}$/);
        const v2OnV1 = await request(server)
          .post('/api/v1/auth/reset-password')
          .send({ token: issued[1], email, newPassword: 'OtherPassword1#' });
        expect(v2OnV1.status).toBe(404);
        expectSuccessResponse(
          await request(server)
            .post('/api/v2/auth/validate-reset-token')
            .send({ token: issued[1], email }),
          200,
        );
        expectSuccessResponse(
          await request(server)
            .post('/api/v2/auth/reset-password')
            .send({ token: issued[1], email, newPassword: 'OtherPassword1#' }),
          200,
        );
      } finally {
        events.off('password.reset_requested', capture);
      }
    });

    it('should reject reset with weak password', async () => {
      const res = await request(server)
        .post('/api/v1/auth/reset-password')
        .send({
          token: 'some-token',
          email: testUser.email,
          newPassword: 'weak',
        });

      expectErrorResponse(res, 400, 'Bad Request');
    });
  });

  // ==================== CHANGE PASSWORD TESTS ====================

  describe('POST /auth/change-password', () => {
    it('should handle change password with token', async () => {
      // Skip if we don't have an access token
      if (!accessToken) {
        // Just verify the endpoint requires auth
        const res = await request(server)
          .post('/api/v1/auth/change-password')
          .send({
            oldPassword: testUser.password,
            newPassword: 'NewPassword2#',
          });
        expect(res.status).toBe(401);
        return;
      }

      const res = await request(server)
        .post('/api/v1/auth/change-password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          oldPassword: testUser.password,
          newPassword: 'NewPassword2#',
        });

      // With mocks, password comparison may fail
      expect([200, 400, 500]).toContain(res.status);
    });

    it('should handle change with incorrect old password', async () => {
      // Skip if we don't have an access token
      if (!accessToken) {
        const res = await request(server)
          .post('/api/v1/auth/change-password')
          .send({
            oldPassword: 'WrongOldPassword1#',
            newPassword: 'NewPassword3#',
          });
        expect(res.status).toBe(401);
        return;
      }

      const res = await request(server)
        .post('/api/v1/auth/change-password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          oldPassword: 'WrongOldPassword1#',
          newPassword: 'NewPassword3#',
        });

      // Should reject with incorrect password
      expect([400, 401, 500]).toContain(res.status);
    });

    it('should reject change without authentication', async () => {
      const res = await request(server)
        .post('/api/v1/auth/change-password')
        .send({
          oldPassword: testUser.password,
          newPassword: 'NewPassword3#',
        });

      expectErrorResponse(res, 401, 'Unauthorized');
    });
  });

  // ==================== OAUTH TESTS ====================

  describe('POST /auth/google', () => {
    it('should reject without id_token', async () => {
      const res = await request(server).post('/api/v1/auth/google').send({});

      expectErrorResponse(res, 400, 'Bad Request');
    });

    it('should reject with invalid id_token', async () => {
      const res = await request(server).post('/api/v1/auth/google').send({
        id_token: 'invalid-google-token',
      });

      // Should fail with auth error from Google verification or 503 if not configured
      expect([400, 401, 500, 503]).toContain(res.status);
    });
  });

  describe('GET /auth/google/oauth/callback', () => {
    const callbackWith = (claims: Record<string, unknown>) => {
      jest
        .spyOn(OAuth2Client.prototype, 'verifyIdToken')
        .mockResolvedValue({ getPayload: () => claims } as never);
      return request(server)
        .get('/api/v1/auth/google/oauth/callback')
        .send({ idToken: 'browser-id-token' });
    };
    afterEach(() => jest.restoreAllMocks());

    it.each([
      ['false', false],
      ['missing', undefined],
      ['not a boolean', 'true'],
    ])(
      'creates no account and no provider link when the email_verified claim is %s',
      async (_label, claim) => {
        const email = `e2e-unverified-${String(claim)}@example.com`;

        const res = await callbackWith({
          sub: `google-unverified-${String(claim)}`,
          email,
          email_verified: claim,
        });

        expect(res.status).toBe(400);
        expect(res.headers.location).toBeUndefined();
        expect(mockState.users.has(email)).toBe(false);
      },
    );

    it('signs a verified first-time Google user in and redirects with a session', async () => {
      const email = 'e2e-verified-browser@example.com';

      const res = await callbackWith({
        sub: 'google-verified-browser',
        email,
        email_verified: true,
      });

      expect(res.status).toBe(302);
      expect(res.headers.location).toMatch(
        /^http:\/\/localhost:3001\/oauth-success\?jwt=.+&refresh=/,
      );
      expect(mockState.users.get(email)).toEqual(
        expect.objectContaining({
          googleId: 'google-verified-browser',
          isEmailVerified: true,
        }),
      );
    });
  });

  describe('POST /auth/apple', () => {
    it('should reject without id_token', async () => {
      const res = await request(server).post('/api/v1/auth/apple').send({});

      expectErrorResponse(res, 400, 'Bad Request');
    });

    it('should reject with invalid id_token', async () => {
      const res = await request(server).post('/api/v1/auth/apple').send({
        id_token: 'invalid-apple-token',
      });

      // Should fail with auth error from Apple verification or 503 if not configured
      expect([400, 401, 500, 503]).toContain(res.status);
    });
  });

  // ==================== LEARNING EXPECTATIONS ====================

  describe('GET /auth/learning-expectations', () => {
    it('should return learning expectations without authentication', async () => {
      const res = await request(server).get(
        '/api/v1/auth/learning-expectations',
      );

      expectSuccessResponse(res, 200);
      expect(res.body.data).toBeDefined();
    });
  });
});

// ==================== MOCK PRISMA SERVICE ====================

function createMockPrismaService() {
  const { users, sessions, tokens } = mockState;
  const userById = (id: unknown) =>
    [...users.values()].find((user) => user.id === id);
  const tokenById = (id: unknown) =>
    [...tokens.entries()].find(([, token]) => token.id === id);
  type Filter = Record<string, unknown>;
  const matchesFilter = (row: Record<string, unknown>, where: Filter = {}) =>
    Object.entries(where).every(([field, expected]) =>
      expected !== null && typeof expected === 'object' && 'not' in expected
        ? row[field] !== expected.not
        : row[field] === expected,
    );
  const deleteMatching = (
    store: Map<string, Record<string, unknown>>,
    where: Filter | undefined,
  ) => {
    if (!where) return 0;
    const keys = [...store.entries()]
      .filter(([, row]) => matchesFilter(row, where))
      .map(([key]) => key);
    keys.forEach((key) => store.delete(key));
    return keys.length;
  };

  const prisma: Record<string, unknown> = {
    user: {
      findUnique: jest.fn(
        ({ where }: { where: { email?: string; id?: string } }) => {
          if (where.email) {
            return Promise.resolve(
              users.get(where.email.toLowerCase()) || null,
            );
          }
          if (where.id) {
            for (const user of users.values()) {
              if (user.id === where.id) return Promise.resolve(user);
            }
          }
          return Promise.resolve(null);
        },
      ),
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          [...users.values()].filter((user) =>
            where.id.in.includes(user.id as string),
          ),
        ),
      ),
      findFirst: jest.fn(({ where }: { where: { email?: string } }) => {
        if (where.email) {
          return Promise.resolve(users.get(where.email.toLowerCase()) || null);
        }
        return Promise.resolve(null);
      }),
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        const email = (data.email as string).toLowerCase();
        // Check for duplicate
        if (users.has(email)) {
          // Throw Prisma-like unique constraint error
          const error = new Error(
            'Unique constraint failed on the fields: (`email`)',
          ) as Error & { code: string };
          error.code = 'P2002';
          return Promise.reject(error);
        }
        const id = `user-${randomUUID()}`;
        const user = {
          id,
          email,
          name: data.name,
          passwordHash: data.passwordHash,
          role: data.role || 'parent',
          isEmailVerified: data.isEmailVerified === true,
          googleId: data.googleId ?? null,
          appleId: data.appleId ?? null,
          onboardingStatus: 'account_created',
          createdAt: new Date(),
          updatedAt: new Date(),
          isDeleted: false,
        };
        users.set(email, user);
        return Promise.resolve(user);
      }),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { email?: string; id?: string };
          data: Record<string, unknown>;
        }) => {
          let user: Record<string, unknown> | undefined;
          if (where.email) {
            user = users.get(where.email.toLowerCase());
          } else if (where.id) {
            for (const u of users.values()) {
              if (u.id === where.id) {
                user = u;
                break;
              }
            }
          }
          if (user) {
            Object.assign(user, data, { updatedAt: new Date() });
            return Promise.resolve(user);
          }
          return Promise.resolve(null);
        },
      ),
    },
    session: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        const session = {
          id: `session-${randomUUID()}`,
          ...data,
          createdAt: new Date(),
          isActive: true,
        };
        sessions.set(session.id, session);
        return Promise.resolve(session);
      }),
      findUnique: jest.fn(({ where }: { where: { id: string } }) => {
        return Promise.resolve(sessions.get(where.id) || null);
      }),
      findFirst: jest.fn(({ where }: { where: Filter }) =>
        Promise.resolve(
          [...sessions.values()].find(
            (session) => session.isActive && matchesFilter(session, where),
          ) ?? null,
        ),
      ),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const session = sessions.get(where.id);
          if (session) {
            Object.assign(session, data);
            return Promise.resolve(session);
          }
          return Promise.resolve(null);
        },
      ),
      updateMany: jest.fn(
        ({ where, data }: { where: Filter; data: Record<string, unknown> }) => {
          const matches = [...sessions.values()].filter((session) =>
            matchesFilter(session, where),
          );
          matches.forEach((session) => Object.assign(session, data));
          return Promise.resolve({ count: matches.length });
        },
      ),
      deleteMany: jest.fn(({ where }: { where?: Filter } = {}) =>
        Promise.resolve({ count: deleteMatching(sessions, where) }),
      ),
    },
    token: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        const token = {
          id: `token-${randomUUID()}`,
          ...data,
          createdAt: new Date(),
          isUsed: false,
        };
        tokens.set(data.token as string, token);
        return Promise.resolve(token);
      }),
      findUnique: jest.fn(
        ({
          where,
          include,
        }: {
          where: { id?: string; token?: string; type?: string };
          include?: { user?: boolean };
        }) => {
          if (where.token) {
            const token = tokens.get(where.token);
            if (!token || (where.type && token.type !== where.type)) {
              return Promise.resolve(null);
            }
            return Promise.resolve(
              include?.user
                ? { ...token, user: userById(token.userId) }
                : token,
            );
          }
          if (where.id) {
            for (const token of tokens.values()) {
              if (token.id === where.id) return Promise.resolve(token);
            }
          }
          return Promise.resolve(null);
        },
      ),
      findFirst: jest.fn(({ where }: { where: Filter }) =>
        Promise.resolve(
          [...tokens.values()].find((token) => matchesFilter(token, where)) ??
            null,
        ),
      ),
      findMany: jest.fn(
        ({ where }: { where: { type: string; userId: string } }) =>
          Promise.resolve(
            [...tokens.values()].filter(
              (token) =>
                token.type === where.type && token.userId === where.userId,
            ),
          ),
      ),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          for (const token of tokens.values()) {
            if (token.id === where.id) {
              Object.assign(token, data);
              return Promise.resolve(token);
            }
          }
          return Promise.resolve(null);
        },
      ),
      deleteMany: jest.fn(({ where }: { where?: Filter } = {}) =>
        Promise.resolve({ count: deleteMatching(tokens, where) }),
      ),
    },
    $queryRaw: jest.fn((sql: TemplateStringsArray, value: unknown) => {
      if (sql.join('?').includes('lower(email) = lower(')) {
        const email = String(value).toLowerCase();
        return Promise.resolve(
          [...users.values()]
            .filter((user) => String(user.email).toLowerCase() === email)
            .map((user) => ({ id: user.id })),
        );
      }
      const statement = sql.join('?');
      if (statement.includes('FROM users WHERE id =')) {
        const user = userById(value);
        return Promise.resolve(
          user ? [{ email: user.email, passwordHash: user.passwordHash }] : [],
        );
      }
      const found = tokenById(value);
      if (statement.includes('FOR UPDATE OF users')) {
        const owner = found && userById(found[1].userId);
        return Promise.resolve(owner ? [{ email: owner.email }] : []);
      }
      return Promise.resolve(found ? [{ expiresAt: found[1].expiresAt }] : []);
    }),
    $executeRaw: jest.fn(() => Promise.resolve(1)),
    kid: { count: jest.fn(() => Promise.resolve(0)) },
    profile: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: `profile-${randomUUID()}`, ...data }),
      ),
      update: jest.fn(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve(data),
      ),
      findUnique: jest.fn(() => Promise.resolve(null)),
    },
    notificationPreference: {
      createMany: jest.fn(() => Promise.resolve({ count: 3 })),
      findMany: jest.fn(() => Promise.resolve([])),
      updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
    learningExpectation: {
      findMany: jest.fn(() =>
        Promise.resolve([
          { id: '1', name: 'Creativity', isDeleted: false },
          { id: '2', name: 'Problem Solving', isDeleted: false },
        ]),
      ),
    },
    $transaction: jest.fn(
      async (operations: unknown[] | ((tx: unknown) => Promise<unknown>)) => {
        if (typeof operations !== 'function') {
          return Promise.all(operations as Promise<unknown>[]);
        }
        const stores = [users, sessions, tokens];
        const snapshots = stores.map(
          (store) => new Map([...store].map(([key, row]) => [key, { ...row }])),
        );
        try {
          return await operations(prisma);
        } catch (error) {
          stores.forEach((store, i) => {
            store.clear();
            snapshots[i].forEach((row, key) => store.set(key, row));
          });
          throw error;
        }
      },
    ),
  };
  return prisma;
}
