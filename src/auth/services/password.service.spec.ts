import { createHash } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
  Logger,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';
import {
  AUTH_REPOSITORY,
  IAuthRepository,
  IAuthRepositoryTransaction,
  TokenWithUser,
} from '../repositories';
import {
  makeToken,
  makeUser,
  makeUserIP,
} from '@/shared/testing/prisma-fixtures';
import { TokenType } from '../dto/auth.dto';
import { AppEvents } from '@/shared/events';
import { Role, OnboardingStatus, Prisma } from '@prisma/client';
import { RedisService } from '@/redis/redis.service';
import { FakeRedisClient, FakeReply } from '@/shared/testing/fake-redis';
import { READ_MISSES } from './reset-attempt-counter';
import { TokenOwnerEmailChangedError } from '../repositories';

jest.mock('bcryptjs', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

import * as bcrypt from 'bcryptjs';

jest.mock('@/shared/utils/generate-token', () => ({
  generateResetCode: jest.fn().mockReturnValue({
    token: 'raw-reset-token',
    expiresAt: new Date('2026-03-01T00:00:00Z'),
  }),
}));

import { generateResetCode } from '@/shared/utils/generate-token';

const accountKey = (email: string) =>
  `password-reset:account-misses:${createHash('sha256')
    .update(email.trim().toLowerCase())
    .digest('hex')}`;

const expectHttpRejection = async (
  promise: Promise<unknown>,
  type: new (...args: never[]) => HttpException,
  status: number,
  message: string,
) => {
  const error = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  expect((error as HttpException).getStatus()).toBe(status);
  expect((error as HttpException).message).toBe(message);
};

describe('PasswordService', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  let service: PasswordService;
  let authRepository: jest.Mocked<IAuthRepository>;
  let tokenService: jest.Mocked<TokenService>;
  let eventEmitter: jest.Mocked<EventEmitter2>;
  let fakeRedis: FakeRedisClient;
  let resetTx: jest.Mocked<IAuthRepositoryTransaction>;

  const mockUser = makeUser({
    passwordHash: '$2a$10$hashedpasswordvalue',
    role: Role.parent,
    onboardingStatus: OnboardingStatus.profile_setup,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  });

  const mockResetToken: TokenWithUser = {
    ...makeToken({
      token: 'hashed-reset-token',
      type: TokenType.PASSWORD_RESET,
      expiresAt: new Date(Date.now() + 86400000), // 24 hours from now
      createdAt: new Date(),
    }),
    user: mockUser,
  };
  const liveResetCode = (overrides: Parameters<typeof makeToken>[0] = {}) =>
    makeToken({
      type: TokenType.PASSWORD_RESET,
      expiresAt: mockResetToken.expiresAt,
      ...overrides,
    });

  beforeEach(async () => {
    // Default bcrypt mocks (can be overridden per-test)
    (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);

    const mockAuthRepository: Partial<jest.Mocked<IAuthRepository>> = {
      findUserByEmail: jest.fn(),
      findUserByEmailIgnoringCase: jest.fn(),
      findUserById: jest.fn(),
      deleteUserTokensByType: jest.fn(),
      createToken: jest.fn(),
      replaceUserToken: jest.fn(),
      findTokenByHashedToken: jest.fn(),
      findTokenById: jest.fn(),
      findTokensByUserEmail: jest.fn().mockResolvedValue([]),
      deleteToken: jest.fn(),
      updateUser: jest.fn(),
      deleteAllUserSessions: jest.fn(),
      transaction: jest.fn(),
      findKnownUserIP: jest.fn(),
      recordUserIP: jest.fn(),
      touchUserIP: jest.fn(),
    };
    resetTx = {
      lockUserForLiveSession: jest.fn(),
      consumeToken: jest.fn().mockResolvedValue(true),
      updateUser: jest.fn((id: string, data: { passwordHash: string }) =>
        mockAuthRepository.updateUser!(id, data),
      ),
      deleteAllUserSessions: jest.fn((userId: string) =>
        mockAuthRepository.deleteAllUserSessions!(userId),
      ),
      markEmailVerified: jest.fn(),
      deleteOtherSessions: jest.fn(),
      findActiveUserLinkedProviderFields: jest.fn(),
      unlinkProviderField: jest.fn(),
    };
    mockAuthRepository.transaction!.mockImplementation((fn) => fn(resetTx));

    const mockTokenService: Partial<jest.Mocked<TokenService>> = {
      hashResetCode: jest.fn().mockReturnValue('hashed-reset-token'),
      hashToken: jest.fn().mockReturnValue('unkeyed-hash-must-not-be-used'),
    };

    const mockEventEmitter: Partial<jest.Mocked<EventEmitter2>> = {
      emit: jest.fn(),
    };

    fakeRedis = new FakeRedisClient();
    const mockRedis = { client: fakeRedis };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PasswordService,
        { provide: RedisService, useValue: mockRedis },
        { provide: AUTH_REPOSITORY, useValue: mockAuthRepository },
        { provide: TokenService, useValue: mockTokenService },
        { provide: EventEmitter2, useValue: mockEventEmitter },
      ],
    }).compile();

    service = module.get<PasswordService>(PasswordService);
    authRepository = module.get(AUTH_REPOSITORY);
    tokenService = module.get(TokenService);
    eventEmitter = module.get(EventEmitter2);
  });

  describe('requestPasswordReset', () => {
    it('issues a code to an account stored with a mixed-case form of the email', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...mockUser,
        email: 'Test@Example.com',
      });
      authRepository.replaceUserToken.mockResolvedValue(makeToken());

      await expect(
        service.requestPasswordReset({ email: 'test@example.com' }),
      ).resolves.toEqual({ message: 'Password reset token sent' });
      expect(authRepository.replaceUserToken).toHaveBeenCalledWith(
        expect.objectContaining({ userId: mockUser.id }),
      );
    });

    it('should create reset token and emit event for existing user', async () => {
      // Arrange
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.deleteUserTokensByType.mockResolvedValue(undefined);
      authRepository.replaceUserToken.mockResolvedValue(makeToken());

      // Act
      const result = await service.requestPasswordReset({
        email: 'test@example.com',
      });

      // Assert
      expect(result).toEqual({ message: 'Password reset token sent' });
      expect(authRepository.findUserByEmailIgnoringCase).toHaveBeenCalledWith(
        'test@example.com',
      );
      expect(authRepository.deleteUserTokensByType).not.toHaveBeenCalled();
      expect(authRepository.replaceUserToken).toHaveBeenCalledWith({
        id: expect.any(String),
        userId: 'user-1',
        token: 'hashed-reset-token',
        expiresAt: expect.any(Date),
        type: TokenType.PASSWORD_RESET,
        expectedEmail: 'test@example.com',
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'password.reset_requested',
        {
          userId: 'user-1',
          email: 'test@example.com',
          resetToken: 'raw-reset-token',
        },
      );
    });

    describe('code issuance', () => {
      beforeEach(() => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
        authRepository.deleteUserTokensByType.mockResolvedValue(undefined);
        authRepository.replaceUserToken.mockResolvedValue(makeToken());
      });

      const uniqueViolation = () =>
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        });

      it.each([
        ['repeated hash collisions', uniqueViolation],
        [
          'a foreign-key failure',
          () =>
            new Prisma.PrismaClientKnownRequestError('Foreign key failed', {
              code: 'P2003',
              clientVersion: 'test',
            }),
        ],
        [
          'an unknown commit outcome',
          () => new Error('Connection terminated unexpectedly'),
        ],
      ])(
        'answers a known email whose code cannot be stored after %s exactly like an unknown email, logging only the error class',
        async (_cause, failure) => {
          const errorSpy = jest
            .spyOn(Logger.prototype, 'error')
            .mockImplementation(() => undefined);
          authRepository.findUserByEmailIgnoringCase.mockResolvedValueOnce(
            null,
          );
          const unknown = await service.requestPasswordReset({
            email: 'ghost@example.com',
          });
          authRepository.replaceUserToken.mockRejectedValue(failure());

          const known = await service
            .requestPasswordReset({ email: 'test@example.com' })
            .catch((error: unknown) => error);

          expect(known).toEqual(unknown);
          expect(eventEmitter.emit).not.toHaveBeenCalledWith(
            'password.reset_requested',
            expect.anything(),
          );
          const logged = errorSpy.mock.calls.map(([line]) => String(line));
          expect(logged).toContainEqual(
            expect.stringMatching(/^Failed to store reset code \(\w+\)$/),
          );
          expect(logged.join('\n')).not.toContain('test@example.com');
        },
      );

      it('issues the code for the email it is delivered to, as the account holds it', async () => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
          ...mockUser,
          email: 'Test@Example.com',
        });

        await service.requestPasswordReset({ email: 'test@example.com' });

        expect(authRepository.replaceUserToken).toHaveBeenCalledWith(
          expect.objectContaining({ expectedEmail: 'Test@Example.com' }),
        );
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'password.reset_requested',
          expect.objectContaining({ email: 'Test@Example.com' }),
        );
      });

      it('emails nothing when the account moved to another email before the code was stored', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        authRepository.replaceUserToken.mockRejectedValue(
          new TokenOwnerEmailChangedError(),
        );

        await expect(
          service.requestPasswordReset({ email: 'test@example.com' }),
        ).resolves.toEqual({ message: 'Password reset token sent' });

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(1);
        expect(eventEmitter.emit).not.toHaveBeenCalledWith(
          'password.reset_requested',
          expect.anything(),
        );
      });

      it('refunds the issuance slot when no code was stored because the account moved to another email', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        authRepository.replaceUserToken.mockRejectedValueOnce(
          new TokenOwnerEmailChangedError(),
        );

        await service.requestPasswordReset({ email: 'test@example.com' });
        expect(fakeRedis.counts()).toEqual([0]);

        await service.requestPasswordReset({ email: 'test@example.com' });
        expect(fakeRedis.counts()).toEqual([1]);
      });

      it('emails an 8-digit code', async () => {
        const actual = jest.requireActual<
          typeof import('@/shared/utils/generate-token')
        >('@/shared/utils/generate-token');
        (generateResetCode as jest.Mock).mockImplementationOnce(
          actual.generateResetCode,
        );

        await service.requestPasswordReset({ email: 'test@example.com' });

        const [, payload] = eventEmitter.emit.mock.calls.find(
          ([name]) => name === 'password.reset_requested',
        ) as [string, { resetToken: string }];
        expect(payload.resetToken).toMatch(/^\d{8}$/);
      });

      it('draws a new code when the stored hash collides with another token', async () => {
        (generateResetCode as jest.Mock)
          .mockReturnValueOnce({ token: 'code-a', expiresAt: new Date() })
          .mockReturnValueOnce({ token: 'code-b', expiresAt: new Date() });
        tokenService.hashResetCode.mockImplementation((t) => `h:${t}`);
        authRepository.replaceUserToken
          .mockRejectedValueOnce(uniqueViolation())
          .mockResolvedValueOnce(makeToken());

        await expect(
          service.requestPasswordReset({ email: 'test@example.com' }),
        ).resolves.toEqual({ message: 'Password reset token sent' });

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(2);
        expect(authRepository.replaceUserToken).toHaveBeenLastCalledWith(
          expect.objectContaining({ token: 'h:code-b' }),
        );
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'password.reset_requested',
          expect.objectContaining({ resetToken: 'code-b' }),
        );
      });

      it('never emails a code whose token failed to persist', async () => {
        (generateResetCode as jest.Mock)
          .mockReturnValueOnce({ token: 'code-a', expiresAt: new Date() })
          .mockReturnValueOnce({ token: 'code-b', expiresAt: new Date() });
        authRepository.replaceUserToken
          .mockRejectedValueOnce(uniqueViolation())
          .mockResolvedValueOnce(makeToken());

        await service.requestPasswordReset({ email: 'test@example.com' });

        expect(eventEmitter.emit).not.toHaveBeenCalledWith(
          'password.reset_requested',
          expect.objectContaining({ resetToken: 'code-a' }),
        );
      });

      it('gives up after repeated collisions without emailing a code', async () => {
        authRepository.replaceUserToken.mockRejectedValue(uniqueViolation());

        await expect(
          service.requestPasswordReset({ email: 'test@example.com' }),
        ).resolves.toEqual({ message: 'Password reset token sent' });

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(5);
        expect(eventEmitter.emit).not.toHaveBeenCalledWith(
          'password.reset_requested',
          expect.anything(),
        );
      });

      it('does not retry unrelated persistence errors', async () => {
        authRepository.replaceUserToken.mockRejectedValue(new Error('db down'));

        await expect(
          service.requestPasswordReset({ email: 'test@example.com' }),
        ).resolves.toEqual({ message: 'Password reset token sent' });

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(1);
      });

      it('keeps the previous code when its replacement cannot be stored, and sends nothing', async () => {
        authRepository.replaceUserToken.mockRejectedValue(new Error('db down'));

        await expect(
          service.requestPasswordReset({ email: 'test@example.com' }),
        ).resolves.toEqual({ message: 'Password reset token sent' });

        expect(authRepository.deleteUserTokensByType).not.toHaveBeenCalled();
        expect(authRepository.deleteToken).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalledWith(
          'password.reset_requested',
          expect.anything(),
        );
      });

      it('does not retry Prisma errors other than a unique violation', async () => {
        authRepository.replaceUserToken.mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError('Foreign key failed', {
            code: 'P2003',
            clientVersion: 'test',
          }),
        );

        await expect(
          service.requestPasswordReset({ email: 'test@example.com' }),
        ).resolves.toEqual({ message: 'Password reset token sent' });

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(1);
      });
    });

    describe('issuance cap', () => {
      const request = (email = 'test@example.com') =>
        service.requestPasswordReset({ email });

      beforeEach(() => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
        authRepository.deleteUserTokensByType.mockResolvedValue(undefined);
        authRepository.replaceUserToken.mockResolvedValue(makeToken());
      });

      it('issues at most 5 codes per email per hour', async () => {
        for (let i = 0; i < 8; i++) await request();

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(5);
        expect(eventEmitter.emit).toHaveBeenCalledTimes(5);
      });

      const waitUntil = async (condition: () => boolean) => {
        for (let i = 0; i < 100 && !condition(); i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(condition()).toBe(true);
      };
      const writeConflict = () =>
        new Prisma.PrismaClientKnownRequestError('Write conflict', {
          code: 'P2034',
          clientVersion: 'test',
        });
      const resetCodeEmails = () =>
        eventEmitter.emit.mock.calls.filter(
          ([event]) => event === 'password.reset_requested',
        );

      it('keeps the issuance budget when storing the code fails before commit, so the owner still gets a code', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        for (let i = 0; i < 5; i++) {
          authRepository.replaceUserToken.mockRejectedValueOnce(
            writeConflict(),
          );
        }
        for (let i = 0; i < 5; i++) {
          await expect(request()).resolves.toEqual({
            message: 'Password reset token sent',
          });
        }
        expect(resetCodeEmails()).toHaveLength(0);

        await expect(request()).resolves.toEqual({
          message: 'Password reset token sent',
        });

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(6);
        expect(resetCodeEmails()).toHaveLength(1);
        expect(fakeRedis.counts()).toEqual([1]);
      });

      it('keeps the issuance budget when the account lookup fails', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        for (let i = 0; i < 5; i++) {
          authRepository.findUserByEmailIgnoringCase.mockRejectedValueOnce(
            new Error('db down'),
          );
        }
        for (let i = 0; i < 5; i++) {
          await expect(request()).rejects.toThrow('db down');
        }

        await request();

        expect(resetCodeEmails()).toHaveLength(1);
        expect(fakeRedis.counts()).toEqual([1]);
      });

      it('spends the issuance budget when the outcome of storing the code stays unknown', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        authRepository.findTokenById.mockRejectedValue(
          new Error('Connection terminated unexpectedly'),
        );
        for (let i = 0; i < 5; i++) {
          authRepository.replaceUserToken.mockRejectedValueOnce(
            new Error('Connection terminated unexpectedly'),
          );
        }
        for (let i = 0; i < 5; i++) {
          await expect(request()).resolves.toEqual({
            message: 'Password reset token sent',
          });
        }

        await expect(request()).resolves.toEqual({
          message: 'Password reset token sent',
        });

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(5);
        expect(resetCodeEmails()).toHaveLength(0);
        expect(fakeRedis.counts()).toEqual([5]);
      });

      it('emails the code when its store lost the acknowledgement but the row committed', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        (generateResetCode as jest.Mock).mockReturnValueOnce({
          token: 'code-acked-late',
          expiresAt: new Date(Date.now() + 3_600_000),
        });
        tokenService.hashResetCode.mockImplementation((t) => `h:${t}`);
        authRepository.replaceUserToken.mockRejectedValueOnce(
          new Error('Connection terminated unexpectedly'),
        );
        authRepository.findTokenById.mockImplementation((id: string) =>
          Promise.resolve({
            ...mockResetToken,
            id,
            userId: mockUser.id,
            token: 'h:code-acked-late',
          }),
        );

        await expect(request()).resolves.toEqual({
          message: 'Password reset token sent',
        });

        const [stored] = authRepository.replaceUserToken.mock.calls[0] as [
          { id: string },
        ];
        expect(stored.id).toEqual(expect.any(String));
        expect(authRepository.findTokenById).toHaveBeenCalledWith(stored.id);
        expect(resetCodeEmails()).toEqual([
          [
            'password.reset_requested',
            expect.objectContaining({ resetToken: 'code-acked-late' }),
          ],
        ]);
        expect(fakeRedis.counts()).toEqual([1]);
      });

      it('keeps the slot spent and emails nothing when a lost-acknowledgement code was already replaced by a concurrent request', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        authRepository.replaceUserToken.mockRejectedValueOnce(
          new Error('Connection terminated unexpectedly'),
        );
        authRepository.findTokenById.mockResolvedValue(null);
        authRepository.findTokenByHashedToken.mockResolvedValue({
          ...mockResetToken,
          id: 'concurrent-replacement',
          userId: mockUser.id,
        });

        await expect(request()).resolves.toEqual({
          message: 'Password reset token sent',
        });

        expect(resetCodeEmails()).toHaveLength(0);
        expect(fakeRedis.counts()).toEqual([1]);
      });

      it('still answers generically when the budget cannot be released after a storage failure', async () => {
        const errorSpy = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        authRepository.replaceUserToken.mockRejectedValueOnce(writeConflict());
        fakeRedis.writeReply = 'down';

        await expect(request()).resolves.toEqual({
          message: 'Password reset token sent',
        });

        expect(fakeRedis.counts()).toEqual([1]);
        expect(errorSpy).toHaveBeenCalledWith(
          'Failed to release reset issuance (Error)',
        );
        expect(errorSpy).toHaveBeenCalledWith(
          'Failed to store reset code (P2034)',
        );
      });

      it('answers over the cap exactly like a successful request', async () => {
        for (let i = 0; i < 5; i++) await request();

        await expect(request()).resolves.toEqual({
          message: 'Password reset token sent',
        });
      });

      it('does not reveal whether the email exists once over the cap', async () => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
        for (let i = 0; i < 5; i++) {
          await expect(request('ghost@example.com')).resolves.toEqual({
            message: 'Password reset token sent',
          });
        }

        authRepository.findUserByEmailIgnoringCase.mockClear();

        await expect(request('ghost@example.com')).resolves.toEqual({
          message: 'Password reset token sent',
        });

        expect(
          authRepository.findUserByEmailIgnoringCase,
        ).not.toHaveBeenCalled();
      });

      it('shares one counter across email casing and whitespace', async () => {
        for (const e of ['a@example.com', 'A@Example.com', ' a@example.com ']) {
          await request(e);
        }

        expect(fakeRedis.counts()).toEqual([3]);
      });

      it('counts each email separately and sets a TTL with the first request', async () => {
        await request('one@example.com');
        await request('two@example.com');

        expect(fakeRedis.counts()).toEqual([1, 1]);
        expect(fakeRedis.liveTtls()).toEqual([3_600_000, 3_600_000]);
      });

      it.each([
        ['unreachable', 'down'],
        ['returning a non-integer reply', 'garbage'],
        ['stalled', 'slow'],
      ] as const)(
        'answers 503 and issues no code while the issuance counter is %s',
        async (_label, reply) => {
          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
          jest
            .spyOn(Logger.prototype, 'error')
            .mockImplementation(() => undefined);
          fakeRedis.chargeReply = reply;

          const outcome = request().catch((error: unknown) => error);
          await jest.advanceTimersByTimeAsync(2000);

          await expect(outcome).resolves.toBeInstanceOf(
            ServiceUnavailableException,
          );
          expect(
            authRepository.findUserByEmailIgnoringCase,
          ).not.toHaveBeenCalled();
          expect(authRepository.replaceUserToken).not.toHaveBeenCalled();
          expect(eventEmitter.emit).not.toHaveBeenCalled();
          jest.useRealTimers();
          jest.restoreAllMocks();
        },
      );

      it('answers 503 without queueing the issuance charge while Redis is reconnecting', async () => {
        fakeRedis.disconnect();

        await expect(request()).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
        fakeRedis.reconnect();
        await new Promise((resolve) => setImmediate(resolve));

        expect(fakeRedis.applied).toEqual([]);
        expect(authRepository.replaceUserToken).not.toHaveBeenCalled();
      });

      it('leaves the existing code untouched when over the cap', async () => {
        for (let i = 0; i < 5; i++) await request();
        const [lastCode] = resetCodeEmails()
          .map(([, payload]) => (payload as { resetToken: string }).resetToken)
          .slice(-1);
        const [stored] = authRepository.replaceUserToken.mock.calls
          .map(([data]) => data)
          .slice(-1);
        authRepository.deleteUserTokensByType.mockClear();
        authRepository.deleteToken.mockClear();
        authRepository.replaceUserToken.mockClear();
        eventEmitter.emit.mockClear();

        await expect(request()).resolves.toEqual({
          message: 'Password reset token sent',
        });

        expect(authRepository.deleteUserTokensByType).not.toHaveBeenCalled();
        expect(authRepository.deleteToken).not.toHaveBeenCalled();
        expect(authRepository.replaceUserToken).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
        const live = {
          ...makeToken({
            ...stored,
            id: 'token-last',
            expiresAt: new Date(Date.now() + 3_600_000),
          }),
          user: mockUser,
        };
        authRepository.findTokenByHashedToken.mockResolvedValue(live);
        authRepository.findTokensByUserEmail.mockResolvedValue([live]);
        await expect(
          service.validateResetToken(lastCode, mockUser.email, {
            token: lastCode,
            email: mockUser.email,
          }),
        ).resolves.toBeDefined();
        expect(tokenService.hashResetCode).toHaveBeenLastCalledWith(
          lastCode,
          'v2',
        );
      });

      it('does not count a denied request, so a slot refunded by a failed fifth replacement admits exactly one more', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        for (let i = 0; i < 4; i++) await request();
        let failFifth!: () => void;
        authRepository.replaceUserToken.mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              failFifth = () => reject(writeConflict());
            }),
        );
        const fifth = request();
        await waitUntil(
          () => authRepository.replaceUserToken.mock.calls.length === 5,
        );

        await request();
        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(5);
        expect(fakeRedis.counts()).toEqual([5]);

        failFifth();
        await expect(fifth).resolves.toEqual({
          message: 'Password reset token sent',
        });
        expect(fakeRedis.counts()).toEqual([4]);

        await request();
        await request();

        expect(authRepository.replaceUserToken).toHaveBeenCalledTimes(6);
        expect(resetCodeEmails()).toHaveLength(5);
        expect(fakeRedis.counts()).toEqual([5]);
      });

      it('ignores a refund from a window that has rolled over', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        let failHeld!: () => void;
        authRepository.replaceUserToken.mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              failHeld = () => reject(writeConflict());
            }),
        );
        const held = request();
        await waitUntil(
          () => authRepository.replaceUserToken.mock.calls.length === 1,
        );

        jest.setSystemTime(Date.now() + 3_600_000);
        await request();
        expect(fakeRedis.counts()).toEqual([1]);

        failHeld();
        await expect(held).resolves.toEqual({
          message: 'Password reset token sent',
        });

        expect(fakeRedis.counts()).toEqual([1]);
        jest.useRealTimers();
      });
    });

    it('answers an unknown email exactly like a known one, issuing nothing and logging no email', async () => {
      const spies = (['log', 'error', 'warn', 'debug'] as const).map((level) =>
        jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
      );
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);

      await expect(
        service.requestPasswordReset({ email: 'nonexistent@example.com' }),
      ).resolves.toEqual({ message: 'Password reset token sent' });

      expect(authRepository.replaceUserToken).not.toHaveBeenCalled();
      expect(authRepository.deleteUserTokensByType).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(JSON.stringify(spies.map((spy) => spy.mock.calls))).not.toContain(
        'nonexistent@example.com',
      );
    });

    it('should alert but NOT record IP when reset requested from an unfamiliar IP', async () => {
      // Arrange
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.findKnownUserIP.mockResolvedValue(null);
      authRepository.deleteUserTokensByType.mockResolvedValue(undefined);
      authRepository.replaceUserToken.mockResolvedValue(makeToken());

      // Act
      await service.requestPasswordReset(
        { email: 'test@example.com' },
        '203.0.113.5',
        'Mozilla/5.0',
      );

      // Assert
      expect(authRepository.findKnownUserIP).toHaveBeenCalledWith(
        'user-1',
        '203.0.113.5',
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith('password.reset_alert', {
        userId: 'user-1',
        email: 'test@example.com',
        ipAddress: '203.0.113.5',
        userAgent: 'Mozilla/5.0',
        timestamp: expect.any(String),
        userName: 'Test User',
      });
      // An unauthenticated request must NOT establish a trusted IP.
      expect(authRepository.recordUserIP).not.toHaveBeenCalled();
      expect(authRepository.touchUserIP).not.toHaveBeenCalled();
    });

    it('should touch a known IP and not alert on a familiar IP', async () => {
      // Arrange
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.findKnownUserIP.mockResolvedValue(
        makeUserIP({ ipAddress: '203.0.113.5' }),
      );
      authRepository.touchUserIP.mockResolvedValue(undefined);
      authRepository.deleteUserTokensByType.mockResolvedValue(undefined);
      authRepository.replaceUserToken.mockResolvedValue(makeToken());

      // Act
      await service.requestPasswordReset(
        { email: 'test@example.com' },
        '203.0.113.5',
        'Mozilla/5.0',
      );

      // Assert
      expect(authRepository.touchUserIP).toHaveBeenCalledWith('ip-1');
      expect(authRepository.recordUserIP).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalledWith(
        'password.reset_alert',
        expect.anything(),
      );
    });

    it('should still reset when the IP check throws', async () => {
      // Arrange
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.findKnownUserIP.mockRejectedValue(new Error('db down'));
      authRepository.deleteUserTokensByType.mockResolvedValue(undefined);
      authRepository.replaceUserToken.mockResolvedValue(makeToken());

      // Act
      const result = await service.requestPasswordReset(
        { email: 'test@example.com' },
        '203.0.113.5',
        'Mozilla/5.0',
      );

      // Assert — reset proceeds despite the alert path failing
      expect(result).toEqual({ message: 'Password reset token sent' });
      expect(authRepository.replaceUserToken).toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'password.reset_requested',
        expect.objectContaining({ userId: 'user-1' }),
      );
    });

    it('should skip the IP check entirely when no IP is provided', async () => {
      // Arrange
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.deleteUserTokensByType.mockResolvedValue(undefined);
      authRepository.replaceUserToken.mockResolvedValue(makeToken());

      // Act
      await service.requestPasswordReset({ email: 'test@example.com' });

      // Assert
      expect(authRepository.findKnownUserIP).not.toHaveBeenCalled();
      expect(authRepository.recordUserIP).not.toHaveBeenCalled();
      expect(authRepository.touchUserIP).not.toHaveBeenCalled();
    });

    it('replaces the previous codes in one repository call, and sends the new code only after it is stored', async () => {
      const callOrder: string[] = [];
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.replaceUserToken.mockImplementation(() => {
        callOrder.push('replace');
        return Promise.resolve(makeToken());
      });
      eventEmitter.emit.mockImplementation((event: string) => {
        callOrder.push(event);
        return true;
      });

      await service.requestPasswordReset({ email: 'test@example.com' });

      expect(callOrder).toEqual(['replace', 'password.reset_requested']);
      expect(authRepository.deleteUserTokensByType).not.toHaveBeenCalled();
    });
  });

  describe('validateResetToken', () => {
    it('reports a code as expired when it expires while the final lookup is pending', async () => {
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick'],
        now: Date.now(),
      });
      const expiresAt = new Date(Date.now() + 1_000);
      const row = { ...mockResetToken, expiresAt };
      authRepository.findTokenByHashedToken
        .mockResolvedValueOnce(row)
        .mockImplementationOnce(() => {
          jest.setSystemTime(expiresAt.getTime() + 1);
          return Promise.resolve(row);
        });

      await expectHttpRejection(
        service.validateResetToken('raw-reset-token', 'test@example.com', {
          token: 'raw-reset-token',
          email: 'test@example.com',
        }),
        UnauthorizedException,
        401,
        'Reset token has expired',
      );
      expect(authRepository.deleteToken).toHaveBeenCalledWith(row.id);
    });

    it('does not report a code as valid when it was replaced while its failure count was read', async () => {
      authRepository.findTokenByHashedToken
        .mockResolvedValueOnce(mockResetToken)
        .mockResolvedValueOnce(null);

      await expectHttpRejection(
        service.validateResetToken('raw-reset-token', 'test@example.com', {
          token: 'raw-reset-token',
          email: 'test@example.com',
        }),
        NotFoundException,
        404,
        'Invalid reset token',
      );
    });

    it('should return success for a valid token', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);

      // Act
      const result = await service.validateResetToken(
        'raw-reset-token',
        'test@example.com',
        { token: 'raw-reset-token', email: 'test@example.com' },
      );

      // Assert
      expect(result).toEqual({ message: 'Valid reset token' });
      expect(tokenService.hashResetCode).toHaveBeenCalledWith(
        'raw-reset-token',
        'v2',
      );
      expect(authRepository.findTokenByHashedToken).toHaveBeenCalledWith(
        'hashed-reset-token',
        TokenType.PASSWORD_RESET,
      );
    });

    it('should throw NotFoundException when token is not found', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.validateResetToken('invalid-token', 'test@example.com', {
          token: 'invalid-token',
          email: 'test@example.com',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw UnauthorizedException when token has expired', async () => {
      // Arrange
      const expiredToken = {
        ...mockResetToken,
        expiresAt: new Date('2020-01-01'),
      };
      authRepository.findTokenByHashedToken.mockResolvedValue(expiredToken);
      authRepository.deleteToken.mockResolvedValue(undefined);

      // Act & Assert
      await expect(
        service.validateResetToken('expired-token', 'test@example.com', {
          token: 'expired-token',
          email: 'test@example.com',
        }),
      ).rejects.toThrow(UnauthorizedException);
      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
    });

    it('should throw NotFoundException when email does not match token user', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);

      // Act & Assert
      await expect(
        service.validateResetToken('raw-reset-token', 'wrong@example.com', {
          token: 'raw-reset-token',
          email: 'wrong@example.com',
        }),
      ).rejects.toThrow(NotFoundException);
    });
    const validate = (token: string, email: string) =>
      service.validateResetToken(token, email, { token, email });

    const stubActiveToken = (id = 'token-1', expiresAt?: Date) => {
      authRepository.findTokensByUserEmail.mockResolvedValue([
        liveResetCode({ id, ...(expiresAt && { expiresAt }) }),
      ]);
    };

    const counterKeys = () => fakeRedis.liveKeys();

    it('rejects a live token with a wrong email exactly like an unknown token', async () => {
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);

      await expectHttpRejection(
        validate('raw-reset-token', 'throwaway@example.com'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
    });

    it('invalidates the active token after 5 wrong guesses and answers with the unknown-token 404', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      for (let i = 0; i < 4; i++) {
        await expect(validate(`g${i}`, 'test@example.com')).rejects.toThrow(
          NotFoundException,
        );
      }
      expect(authRepository.deleteToken).not.toHaveBeenCalled();

      await expect(validate('g4', 'test@example.com')).rejects.toThrow(
        new NotFoundException('Invalid reset token'),
      );

      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
      expect(authRepository.deleteUserTokensByType).not.toHaveBeenCalled();
    });

    it('refuses further guesses once the cap is hit, even with the correct code', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      for (let i = 0; i < 5; i++) {
        await expect(validate(`g${i}`, 'test@example.com')).rejects.toThrow(
          NotFoundException,
        );
      }
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);

      const err: unknown = await validate(
        'raw-reset-token',
        'test@example.com',
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(NotFoundException);
      expect((err as NotFoundException).getStatus()).toBe(404);
      expect((err as NotFoundException).message).toBe('Invalid reset token');
    });

    it('charges mismatched-email guesses to the token owner, so rotating emails cannot evade the cap', async () => {
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      for (let i = 0; i < 5; i++) {
        await expectHttpRejection(
          validate('raw-reset-token', `t${i}@example.com`),
          NotFoundException,
          404,
          'Invalid reset token',
        );
      }
      await new Promise((resolve) => setImmediate(resolve));

      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
    });

    it('charges no reset code for an email with no active reset token, only the shared unowned-miss counter', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      for (let i = 0; i < 20; i++) {
        await expect(validate(`g${i}`, 'nobody@example.com')).rejects.toThrow(
          NotFoundException,
        );
      }

      expect(counterKeys()).toEqual([
        accountKey('nobody@example.com'),
        'password-reset:unowned-misses',
      ]);
      expect(authRepository.deleteToken).not.toHaveBeenCalled();
    });

    it('charges the shared unowned-miss counter, not an expired code, when the account holds only expired reset codes', async () => {
      stubActiveToken('token-old', new Date(Date.now() - 1000));
      authRepository.findTokenByHashedToken.mockResolvedValue(null);

      await expect(validate('g0', 'test@example.com')).rejects.toThrow(
        new NotFoundException('Invalid reset token'),
      );

      expect(counterKeys()).toEqual([
        accountKey('test@example.com'),
        'password-reset:unowned-misses',
      ]);
    });

    it('looks up the codes to charge with the email exactly as submitted, as issuance does', async () => {
      authRepository.findTokenByHashedToken.mockResolvedValue(null);

      await expect(validate('g0', 'Test@Example.com')).rejects.toThrow(
        NotFoundException,
      );

      expect(authRepository.findTokensByUserEmail).toHaveBeenCalledWith(
        'Test@Example.com',
        TokenType.PASSWORD_RESET,
      );
    });

    it('lets the owner use a freshly issued code after an attacker burned the previous one', async () => {
      let stored: { id: string; hash: string } | null = {
        id: 'token-1',
        hash: 'h:old-code',
      };
      tokenService.hashResetCode.mockImplementation((t) => `h:${t}`);
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.findTokensByUserEmail.mockImplementation(() =>
        Promise.resolve(stored ? [liveResetCode({ id: stored.id })] : []),
      );
      authRepository.findTokenByHashedToken.mockImplementation((hash) =>
        Promise.resolve(
          stored && stored.hash === hash
            ? { ...mockResetToken, id: stored.id }
            : null,
        ),
      );
      authRepository.deleteToken.mockImplementation((id) => {
        if (stored?.id === id) stored = null;
        return Promise.resolve();
      });
      authRepository.deleteUserTokensByType.mockImplementation(() => {
        stored = null;
        return Promise.resolve();
      });
      authRepository.replaceUserToken.mockImplementation((data) => {
        stored = { id: 'token-2', hash: data.token };
        return Promise.resolve(makeToken({ id: 'token-2' }));
      });
      (generateResetCode as jest.Mock).mockReturnValueOnce({
        token: 'new-code',
        expiresAt: new Date(Date.now() + 86400000),
      });
      for (let i = 0; i < 5; i++) {
        await expect(validate(`g${i}`, 'test@example.com')).rejects.toThrow(
          NotFoundException,
        );
      }
      expect(stored).toBeNull();

      await service.requestPasswordReset({ email: 'test@example.com' });

      expect(stored).toEqual({ id: 'token-2', hash: 'h:new-code' });
      await expect(validate('new-code', 'test@example.com')).resolves.toEqual({
        message: 'Valid reset token',
      });
    });

    it('deletes the active token when the pre-lookup counter is already past the cap', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      fakeRedis.seed('password-reset:token-failures:token-1', 5);

      await expectHttpRejection(
        validate('raw-reset-token', 'test@example.com'),
        NotFoundException,
        404,
        'Invalid reset token',
      );

      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
    });

    it('does not clear the counter when validation fails', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      await expect(validate('x', 'test@example.com')).rejects.toThrow(
        NotFoundException,
      );
      expect(counterKeys()).toEqual([
        accountKey('test@example.com'),
        'password-reset:token-failures:token-1',
      ]);
    });

    it('keeps the counter after a successful validation, since validating does not consume the code', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      await expect(validate('x', 'test@example.com')).rejects.toThrow(
        NotFoundException,
      );
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);

      await validate('raw-reset-token', 'test@example.com');

      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        1,
      );
      expect(fakeRedis.applied).not.toContain('del');
    });

    it('treats an expired token with a wrong email as unknown and keeps the token', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      authRepository.findTokenByHashedToken.mockResolvedValue({
        ...mockResetToken,
        expiresAt: new Date('2020-01-01'),
      });

      await expect(
        validate('raw-reset-token', 'other@example.com'),
      ).rejects.toThrow(NotFoundException);
      expect(authRepository.deleteToken).not.toHaveBeenCalled();
    });

    it('charges the live code once when an expired code is presented with the owner email in other casing', async () => {
      stubActiveToken('token-live');
      authRepository.findTokenByHashedToken.mockResolvedValue({
        ...mockResetToken,
        id: 'token-expired',
        expiresAt: new Date('2020-01-01'),
        user: { ...mockUser, email: 'Test@Example.com' },
      });

      await expect(
        validate('raw-reset-token', 'test@example.com'),
      ).rejects.toThrow(UnauthorizedException);
      expect(counterKeys()).toEqual([
        accountKey('test@example.com'),
        'password-reset:token-failures:token-live',
      ]);
      expect(
        fakeRedis.failures('password-reset:token-failures:token-live'),
      ).toBe(1);
    });

    it.each(['validate', 'reset'] as const)(
      'records exactly one account miss when %s meets an expired owned code',
      async (entry) => {
        stubActiveToken('token-live');
        authRepository.findTokenByHashedToken.mockResolvedValue({
          ...mockResetToken,
          id: 'token-expired',
          expiresAt: new Date('2020-01-01'),
        });

        await expectHttpRejection(
          entry === 'validate'
            ? validate('raw-reset-token', 'test@example.com')
            : service.resetPassword(
                'raw-reset-token',
                'test@example.com',
                'NewPass1#',
                {} as never,
              ),
          UnauthorizedException,
          401,
          'Reset token has expired',
        );
        expect(fakeRedis.failures(accountKey('test@example.com'))).toBe(1);
      },
    );

    it('sets a TTL on the counter in the same atomic operation as the first failure', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      await expect(validate('x', 'test@example.com')).rejects.toThrow(
        NotFoundException,
      );
      expect(fakeRedis.liveTtls()).toEqual([86_400_000, 86_400_000]);
    });

    it('gives a counter with no TTL an expiry on the next attempt', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      await expect(validate('a', 'test@example.com')).rejects.toThrow(
        NotFoundException,
      );
      fakeRedis.seed('password-reset:token-failures:token-1', 1, null);

      await expect(validate('b', 'test@example.com')).rejects.toThrow(
        NotFoundException,
      );

      expect(fakeRedis.liveTtls()).toEqual([86_400_000, 86_400_000]);
    });

    it('answers 503 when charging a later owned token fails, still burning the token whose charge reached the cap', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      authRepository.findTokensByUserEmail.mockResolvedValue([
        liveResetCode({ id: 'token-1' }),
        liveResetCode({ id: 'token-2' }),
      ]);
      fakeRedis.seed('password-reset:token-failures:token-1', 4);
      const evalOnce = FakeRedisClient.prototype.eval;
      jest
        .spyOn(fakeRedis, 'eval')
        .mockImplementationOnce(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        })
        .mockImplementationOnce(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        })
        .mockImplementationOnce(() =>
          Promise.reject(new Error('Connection is closed.')),
        );

      authRepository.findTokenByHashedToken.mockResolvedValue(null);

      await expect(
        validate('raw-reset-token', 'test@example.com'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      await new Promise((resolve) => setImmediate(resolve));

      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        5,
      );
      expect(authRepository.deleteToken.mock.calls).toEqual([['token-1']]);
      jest.restoreAllMocks();
    });

    it('sends no failure-count clear while the client is reconnecting, so nothing is queued to replay', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      const evalOnce = FakeRedisClient.prototype.eval;
      jest
        .spyOn(fakeRedis, 'eval')
        .mockImplementationOnce(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        })
        .mockImplementationOnce(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        })
        .mockImplementationOnce(function (this: FakeRedisClient, ...args) {
          const check = evalOnce.apply(this, args);
          fakeRedis.disconnect();
          return check;
        })
        .mockImplementation(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        });

      await expect(
        service.resetPassword('raw-reset-token', 'test@example.com', 'x', {
          token: 'raw-reset-token',
          email: 'test@example.com',
          newPassword: 'x',
        }),
      ).resolves.toEqual({ message: 'Password has been reset successfully' });
      fakeRedis.reconnect();
      await new Promise((resolve) => setImmediate(resolve));

      expect(fakeRedis.applied).not.toContain('del');
    });

    it.each(['disconnected', 'charge-down', 'charge-late'] as const)(
      'answers an unknown code identically whether or not the email has reset codes while redis is %s',
      async (outage) => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        authRepository.findTokenByHashedToken.mockResolvedValue(null);
        if (outage === 'disconnected') fakeRedis.disconnect();
        if (outage === 'charge-down') fakeRedis.chargeReply = 'down';
        if (outage === 'charge-late') fakeRedis.chargeReply = 'late';
        const outcome = async (codes: ReturnType<typeof makeToken>[]) => {
          authRepository.findTokensByUserEmail.mockResolvedValue(codes);
          const pending = validate('wrong', 'test@example.com').catch(
            (e: HttpException) => [e.getStatus(), e.getResponse()],
          );
          await jest.advanceTimersByTimeAsync(5000);
          return pending;
        };

        const withCodes = await outcome([liveResetCode()]);
        const withoutCodes = await outcome([]);

        expect(withCodes).toEqual([503, expect.anything()]);
        expect(withoutCodes).toEqual(withCodes);
      },
    );

    it('charges no counter for an expired code owned by another account', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      authRepository.findTokenByHashedToken.mockResolvedValue({
        ...mockResetToken,
        id: 'foreign-old',
        expiresAt: new Date('2020-01-01'),
      });

      await expectHttpRejection(
        validate('raw-reset-token', 'other@example.com'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
      await new Promise((resolve) => setImmediate(resolve));

      expect(
        fakeRedis.failures('password-reset:token-failures:foreign-old'),
      ).toBeUndefined();
      expect(counterKeys()).toEqual([
        accountKey('other@example.com'),
        'password-reset:unowned-misses',
      ]);
    });

    it('keeps a code locked after a lost fifth charge until just before its original expiry, with no further request', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const originalExpiry = new Date(Date.now() + 24 * 3_600_000);
      stubActiveToken('token-1', originalExpiry);
      authRepository.findTokenByHashedToken.mockResolvedValue(null);
      for (let i = 0; i < 4; i++) {
        await expect(validate(`g${i}`, 'test@example.com')).rejects.toThrow(
          NotFoundException,
        );
      }
      fakeRedis.chargeReply = 'late';
      fakeRedis.chargeReplyFor = (key) =>
        key === accountKey('test@example.com') ? 'ok' : undefined;

      const guess = validate('wrong', 'test@example.com').catch(
        (e: HttpException) => e.getStatus(),
      );
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await jest.advanceTimersByTimeAsync(5000);
      expect(await guess).toBe(503);
      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        5,
      );
      expect(authRepository.deleteToken).not.toHaveBeenCalled();

      fakeRedis.chargeReply = 'ok';
      await jest.advanceTimersByTimeAsync(
        originalExpiry.getTime() - 1000 - Date.now(),
      );
      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        5,
      );
      authRepository.findTokenByHashedToken.mockResolvedValue({
        ...mockResetToken,
        expiresAt: originalExpiry,
      });

      await expectHttpRejection(
        validate('raw-reset-token', 'test@example.com'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
    });

    it('rejects a code that expires while its failure count is being read, charging the shared unowned counter and deleting the code', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      const expiresAt = new Date(Date.now() + 1000);
      stubActiveToken('token-1', expiresAt);
      authRepository.findTokenByHashedToken.mockResolvedValue({
        ...mockResetToken,
        expiresAt,
      });
      const evalOnce = FakeRedisClient.prototype.eval;
      jest
        .spyOn(fakeRedis, 'eval')
        .mockImplementationOnce(function (this: FakeRedisClient, ...args) {
          return new Promise((resolve) => {
            setTimeout(() => resolve(evalOnce.apply(this, args)), 1500);
          });
        })
        .mockImplementation(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        });

      const outcome = validate('raw-reset-token', 'test@example.com').catch(
        (e: HttpException) => e,
      );
      for (
        let i = 0;
        i < 100 && jest.mocked(fakeRedis.eval).mock.calls.length === 0;
        i++
      ) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (jest.mocked(fakeRedis.eval).mock.calls.length === 0) {
        throw new Error('Expected a failure-counter read');
      }
      await jest.advanceTimersByTimeAsync(1500);

      expect(await outcome).toEqual(
        new UnauthorizedException('Reset token has expired'),
      );
      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        undefined,
      );
      expect(fakeRedis.failures('password-reset:unowned-misses')).toBe(1);
      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
    });

    it('keeps a cap reached by a concurrent wrong guess when the valid code is validated, so the code stays locked', async () => {
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.deleteToken.mockRejectedValue(new Error('db down'));
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      fakeRedis.seed('password-reset:token-failures:token-1', 4, 86_400_000);
      const evalOnce = FakeRedisClient.prototype.eval;
      jest
        .spyOn(fakeRedis, 'eval')
        .mockImplementationOnce(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        })
        .mockImplementationOnce(async function (
          this: FakeRedisClient,
          ...args
        ) {
          const read = await evalOnce.apply(this, args);
          fakeRedis.seed(
            'password-reset:token-failures:token-1',
            5,
            86_400_000,
          );
          return read;
        })
        .mockImplementation(function (this: FakeRedisClient, ...args) {
          return evalOnce.apply(this, args);
        });

      await expect(
        validate('raw-reset-token', 'test@example.com'),
      ).resolves.toEqual({ message: 'Valid reset token' });

      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        5,
      );
      await expectHttpRejection(
        validate('raw-reset-token', 'test@example.com'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
    });

    it('rejects a capped owned code without charging it again, and burns it', async () => {
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.findTokensByUserEmail.mockResolvedValue([mockResetToken]);
      fakeRedis.seed('password-reset:token-failures:token-1', 5);

      await expectHttpRejection(
        validate('raw-reset-token', 'test@example.com'),
        NotFoundException,
        404,
        'Invalid reset token',
      );

      expect(fakeRedis.applied).toEqual(['charge', 'read', 'confirm']);
      expect(fakeRedis.failures(accountKey('test@example.com'))).toBe(1);
      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        5,
      );
      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
    });

    it('burns a live code presented with another email when its owner charge fails, answering the same 404', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      const ownerKey = `password-reset:token-failures:${mockResetToken.id}`;
      const evalOnce = FakeRedisClient.prototype.eval;
      jest.spyOn(fakeRedis, 'eval').mockImplementation(function (
        this: FakeRedisClient,
        ...args
      ) {
        return args.includes(ownerKey)
          ? Promise.reject(new Error('Connection is closed.'))
          : evalOnce.apply(this, args);
      });

      await expectHttpRejection(
        validate('raw-reset-token', 'other@example.com'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
      await new Promise((resolve) => setImmediate(resolve));

      expect(fakeRedis.failures('password-reset:unowned-misses')).toBe(1);
      expect(authRepository.deleteToken).toHaveBeenCalledWith(
        mockResetToken.id,
      );
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to charge reset token owner (Error)',
      );
    });

    it('queues no foreign-token charge while the client is reconnecting', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      fakeRedis.disconnect();

      await expect(
        validate('raw-reset-token', 'other@example.com'),
      ).rejects.toThrow(ServiceUnavailableException);
      fakeRedis.reconnect();
      await new Promise((resolve) => setImmediate(resolve));

      expect(fakeRedis.applied).toEqual([]);
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to count reset attempt (RedisNotReadyError)',
      );
    });

    it('lets only 10 guesses of a concurrent burst of 20 reach the code, records them and burns it', async () => {
      stubActiveToken();
      authRepository.findTokenByHashedToken.mockResolvedValue(null);

      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) =>
          validate(`guess-${i}`, 'test@example.com'),
        ),
      );

      expect(
        results.every(
          (r) =>
            r.status === 'rejected' && r.reason instanceof NotFoundException,
        ),
      ).toBe(true);
      expect(authRepository.findTokenByHashedToken).toHaveBeenCalledTimes(10);
      expect(fakeRedis.failures(accountKey('test@example.com'))).toBe(10);
      expect(fakeRedis.failures('password-reset:token-failures:token-1')).toBe(
        10,
      );
      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
    });
  });

  describe('resetPassword', () => {
    it('should reset password successfully with valid token', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.updateUser.mockResolvedValue(makeUser());
      authRepository.deleteToken.mockResolvedValue(undefined);
      authRepository.deleteAllUserSessions.mockResolvedValue(undefined);

      // Act
      const result = await service.resetPassword(
        'raw-reset-token',
        'test@example.com',
        'NewPassword1#',
        {
          token: 'raw-reset-token',
          email: 'test@example.com',
          newPassword: 'NewPassword1#',
        },
      );

      // Assert
      expect(result).toEqual({
        message: 'Password has been reset successfully',
      });
      expect(authRepository.updateUser).toHaveBeenCalledWith('user-1', {
        passwordHash: expect.any(String),
      });
      expect(resetTx.consumeToken).toHaveBeenCalledWith(
        'token-1',
        'test@example.com',
      );
      expect(authRepository.deleteAllUserSessions).toHaveBeenCalledWith(
        'user-1',
      );
    });

    it('should record the requesting IP as known on successful completion', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.updateUser.mockResolvedValue(makeUser());
      authRepository.deleteToken.mockResolvedValue(undefined);
      authRepository.deleteAllUserSessions.mockResolvedValue(undefined);
      authRepository.findKnownUserIP.mockResolvedValue(null);
      authRepository.recordUserIP.mockResolvedValue(undefined);

      // Act
      await service.resetPassword(
        'raw-reset-token',
        'test@example.com',
        'NewPassword1#',
        {
          token: 'raw-reset-token',
          email: 'test@example.com',
          newPassword: 'NewPassword1#',
        },
        '203.0.113.5',
        'Mozilla/5.0',
      );

      // Assert — the IP becomes known only after the token-authenticated reset
      expect(authRepository.recordUserIP).toHaveBeenCalledWith(
        'user-1',
        '203.0.113.5',
        'Mozilla/5.0',
      );
    });

    it('should touch an already-known IP on completion without duplicating it', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.updateUser.mockResolvedValue(makeUser());
      authRepository.deleteToken.mockResolvedValue(undefined);
      authRepository.deleteAllUserSessions.mockResolvedValue(undefined);
      authRepository.findKnownUserIP.mockResolvedValue(makeUserIP());
      authRepository.touchUserIP.mockResolvedValue(undefined);

      // Act
      await service.resetPassword(
        'raw-reset-token',
        'test@example.com',
        'NewPassword1#',
        {
          token: 'raw-reset-token',
          email: 'test@example.com',
          newPassword: 'NewPassword1#',
        },
        '203.0.113.5',
        'Mozilla/5.0',
      );

      // Assert
      expect(authRepository.touchUserIP).toHaveBeenCalledWith('ip-1');
      expect(authRepository.recordUserIP).not.toHaveBeenCalled();
    });

    it('should still complete the reset when IP recording fails', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.updateUser.mockResolvedValue(makeUser());
      authRepository.deleteToken.mockResolvedValue(undefined);
      authRepository.deleteAllUserSessions.mockResolvedValue(undefined);
      // Unfamiliar IP, then the persistence itself fails — exercises the
      // recordUserIP best-effort path (not just the lookup).
      authRepository.findKnownUserIP.mockResolvedValue(null);
      authRepository.recordUserIP.mockRejectedValue(new Error('db down'));

      // Act
      const result = await service.resetPassword(
        'raw-reset-token',
        'test@example.com',
        'NewPassword1#',
        {
          token: 'raw-reset-token',
          email: 'test@example.com',
          newPassword: 'NewPassword1#',
        },
        '203.0.113.5',
        'Mozilla/5.0',
      );

      // Assert — recording is best-effort and must not fail the reset
      expect(result).toEqual({
        message: 'Password has been reset successfully',
      });
    });

    it('should throw NotFoundException when token is not found', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.resetPassword(
          'invalid-token',
          'test@example.com',
          'NewPass1#',
          {
            token: 'invalid-token',
            email: 'test@example.com',
            newPassword: 'NewPass1#',
          },
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw UnauthorizedException when token has expired', async () => {
      // Arrange
      const expiredToken = {
        ...mockResetToken,
        expiresAt: new Date('2020-01-01'),
      };
      authRepository.findTokenByHashedToken.mockResolvedValue(expiredToken);
      authRepository.deleteToken.mockResolvedValue(undefined);

      // Act & Assert
      await expect(
        service.resetPassword(
          'expired-token',
          'test@example.com',
          'NewPass1#',
          {
            token: 'expired-token',
            email: 'test@example.com',
            newPassword: 'NewPass1#',
          },
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
    });

    it('should invalidate all user sessions after password reset', async () => {
      // Arrange
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      authRepository.updateUser.mockResolvedValue(makeUser());
      authRepository.deleteToken.mockResolvedValue(undefined);
      authRepository.deleteAllUserSessions.mockResolvedValue(undefined);

      // Act
      await service.resetPassword(
        'raw-reset-token',
        'test@example.com',
        'NewPassword1#',
        {
          token: 'raw-reset-token',
          email: 'test@example.com',
          newPassword: 'NewPassword1#',
        },
      );

      // Assert
      expect(authRepository.deleteAllUserSessions).toHaveBeenCalledWith(
        'user-1',
      );
    });

    it('treats an expired token with a wrong email as unknown and keeps the token', async () => {
      authRepository.findTokenByHashedToken.mockResolvedValue({
        ...mockResetToken,
        expiresAt: new Date('2020-01-01'),
      });

      await expect(
        service.resetPassword(
          'raw-reset-token',
          'other@example.com',
          'N1#aaaaa',
          {
            token: 'raw-reset-token',
            email: 'other@example.com',
            newPassword: 'N1#aaaaa',
          },
        ),
      ).rejects.toThrow(NotFoundException);
      expect(authRepository.deleteToken).not.toHaveBeenCalled();
    });

    it('leaves the password and sessions untouched when the code is consumed concurrently', async () => {
      authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
      resetTx.consumeToken.mockResolvedValue(false);

      await expectHttpRejection(
        service.resetPassword('raw-reset-token', 'test@example.com', 'x', {
          token: 'raw-reset-token',
          email: 'test@example.com',
          newPassword: 'x',
        }),
        NotFoundException,
        404,
        'Invalid reset token',
      );
      expect(authRepository.updateUser).not.toHaveBeenCalled();
      expect(authRepository.deleteAllUserSessions).not.toHaveBeenCalled();
    });

    describe('email binding', () => {
      it('claims the code for the email the requester supplied, trimmed and lowercased', async () => {
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);

        await service.resetPassword(
          'raw-reset-token',
          ' Test@Example.com ',
          'NewPass1#',
          {
            token: 'raw-reset-token',
            email: ' Test@Example.com ',
            newPassword: 'NewPass1#',
          },
        );

        expect(resetTx.consumeToken).toHaveBeenCalledWith(
          'token-1',
          'test@example.com',
        );
      });

      it('leaves the password and sessions untouched when the owner moved to another email before the claim', async () => {
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
        resetTx.consumeToken.mockImplementation((_id, expectedEmail) =>
          Promise.resolve(expectedEmail === 'moved@example.com'),
        );

        await expectHttpRejection(
          service.resetPassword('raw-reset-token', 'test@example.com', 'x', {
            token: 'raw-reset-token',
            email: 'test@example.com',
            newPassword: 'x',
          }),
          NotFoundException,
          404,
          'Invalid reset token',
        );

        expect(authRepository.updateUser).not.toHaveBeenCalled();
        expect(authRepository.deleteAllUserSessions).not.toHaveBeenCalled();
      });

      it('rejects a valid token presented with a different email and leaves the account untouched', async () => {
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);

        await expect(
          service.resetPassword(
            'raw-reset-token',
            'attacker@example.com',
            'NewPass1#',
            {
              token: 'raw-reset-token',
              email: 'attacker@example.com',
              newPassword: 'NewPass1#',
            },
          ),
        ).rejects.toThrow(NotFoundException);

        expect(authRepository.updateUser).not.toHaveBeenCalled();
        expect(authRepository.deleteAllUserSessions).not.toHaveBeenCalled();
        expect(authRepository.deleteToken).not.toHaveBeenCalled();
      });

      it('accepts the owner email regardless of the stored casing', async () => {
        authRepository.findTokenByHashedToken.mockResolvedValue({
          ...mockResetToken,
          user: { ...mockUser, email: 'Test@Example.com' },
        });

        await expect(
          service.resetPassword(
            'raw-reset-token',
            'test@example.com',
            'NewPass1#',
            {
              token: 'raw-reset-token',
              email: 'test@example.com',
              newPassword: 'NewPass1#',
            },
          ),
        ).resolves.toEqual({ message: 'Password has been reset successfully' });
        expect(authRepository.updateUser).toHaveBeenCalledWith(
          mockResetToken.userId,
          { passwordHash: 'hashed-password' },
        );
      });
    });

    describe('attempt cap', () => {
      const attempt = (token: string, email = 'test@example.com') =>
        service.resetPassword(token, email, 'NewPass1#', {
          token,
          email,
          newPassword: 'NewPass1#',
        });

      const stubActiveToken = () => {
        authRepository.findTokensByUserEmail.mockResolvedValue([
          liveResetCode(),
        ]);
      };

      it('invalidates the token after 5 wrong guesses and never resets with the correct code afterwards', async () => {
        stubActiveToken();
        authRepository.findTokenByHashedToken.mockResolvedValue(null);
        for (let i = 0; i < 5; i++) {
          await expect(attempt(`guess-${i}`)).rejects.toThrow(
            NotFoundException,
          );
        }
        expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');

        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
        await expect(attempt('raw-reset-token')).rejects.toThrow(
          new NotFoundException('Invalid reset token'),
        );
        expect(authRepository.updateUser).not.toHaveBeenCalled();
      });

      it('charges a mismatched-email guess to the token owner', async () => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
        for (let i = 0; i < 5; i++) {
          await expect(
            attempt('raw-reset-token', `rotating-${i}@example.com`),
          ).rejects.toThrow(NotFoundException);
        }
        await new Promise((resolve) => setImmediate(resolve));

        expect(authRepository.deleteToken).toHaveBeenCalledWith('token-1');
        expect(authRepository.updateUser).not.toHaveBeenCalled();
      });

      it('sends the caller charge before the token owner charge, so a slow owner command cannot delay the caller verdict', async () => {
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
        authRepository.findTokensByUserEmail.mockResolvedValue([
          liveResetCode({ id: 'token-2' }),
        ]);
        const sent: string[] = [];
        const evalOnce = FakeRedisClient.prototype.eval;
        jest.spyOn(fakeRedis, 'eval').mockImplementation(function (
          this: FakeRedisClient,
          ...args
        ) {
          sent.push(args[2]);
          return evalOnce.apply(this, args);
        });

        await expectHttpRejection(
          attempt('raw-reset-token', 'other@example.com'),
          NotFoundException,
          404,
          'Invalid reset token',
        );
        await new Promise((resolve) => setImmediate(resolve));

        expect(sent).toEqual([
          accountKey('other@example.com'),
          'password-reset:token-failures:token-2',
          'password-reset:token-failures:token-1',
          accountKey('other@example.com'),
        ]);
      });

      it('answers a mismatched email without waiting on the token owner charge, which gives up after the deadline', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        const errorSpy = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
        const ownerKey = `password-reset:token-failures:${mockResetToken.id}`;
        const evalOnce = FakeRedisClient.prototype.eval;
        jest.spyOn(fakeRedis, 'eval').mockImplementation(function (
          this: FakeRedisClient,
          ...args
        ) {
          return args.includes(ownerKey)
            ? new Promise(() => undefined)
            : evalOnce.apply(this, args);
        });

        await expectHttpRejection(
          attempt('raw-reset-token', 'other@example.com'),
          NotFoundException,
          404,
          'Invalid reset token',
        );
        expect(errorSpy).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(2000);

        expect(errorSpy).toHaveBeenCalledWith(
          'Failed to charge reset token owner (HealthCheckTimeoutError)',
        );
        errorSpy.mockRestore();
        jest.useRealTimers();
      });

      it('logs a failed token owner charge without the email or token', async () => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
        authRepository.deleteToken.mockRejectedValue(
          Object.assign(new Error(`db down for ${mockUser.email}`), {
            code: 'P1001',
          }),
        );
        fakeRedis.seed('password-reset:token-failures:token-1', 4);
        const errorSpy = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);

        await expect(
          attempt('raw-reset-token', 'other@example.com'),
        ).rejects.toThrow(NotFoundException);
        await new Promise((resolve) => setImmediate(resolve));

        expect(errorSpy).toHaveBeenCalledWith(
          'Failed to charge reset token owner (P1001)',
        );
        const logged = JSON.stringify(errorSpy.mock.calls);
        expect(logged).not.toContain(mockUser.email);
        expect(logged).not.toContain('raw-reset-token');
        errorSpy.mockRestore();
      });

      const mixedBurst = async (
        order: 'reset-claims-first' | 'misses-burn-first',
      ) => {
        let live = true;
        const events: string[] = [];
        authRepository.findTokensByUserEmail.mockImplementation(() =>
          Promise.resolve(live ? [liveResetCode()] : []),
        );
        fakeRedis.seed('password-reset:token-failures:token-1', 4);
        tokenService.hashResetCode.mockImplementation((code) => `h:${code}`);
        authRepository.findTokenByHashedToken.mockImplementation((hash) =>
          Promise.resolve(
            live && hash === 'h:raw-reset-token' ? mockResetToken : null,
          ),
        );
        authRepository.updateUser.mockResolvedValue(makeUser());

        let validCodeRead!: () => void;
        const readByValidCode = new Promise<void>((resolve) => {
          validCodeRead = resolve;
        });
        let tokenClaimed!: () => void;
        const claimedByReset = new Promise<void>((resolve) => {
          tokenClaimed = resolve;
        });
        let tokenDeleted!: () => void;
        const deletedByMisses = new Promise<void>((resolve) => {
          tokenDeleted = resolve;
        });
        authRepository.deleteToken.mockImplementation(() => {
          if (live) events.push('burned');
          live = false;
          tokenDeleted();
          return Promise.resolve();
        });
        resetTx.consumeToken.mockImplementation(async () => {
          if (order === 'misses-burn-first') await deletedByMisses;
          const claimed = live;
          if (claimed) events.push('claimed');
          live = false;
          tokenClaimed();
          return claimed;
        });
        const evalOnce = FakeRedisClient.prototype.eval;
        jest.spyOn(fakeRedis, 'eval').mockImplementation(async function (
          this: FakeRedisClient,
          ...args
        ) {
          if (args[2] === accountKey('test@example.com')) {
            return evalOnce.apply(this, args);
          }
          if (args[0] === READ_MISSES) {
            const read = await evalOnce.apply(this, args);
            validCodeRead();
            return read;
          }
          await (order === 'reset-claims-first'
            ? claimedByReset
            : readByValidCode);
          return evalOnce.apply(this, args);
        });

        const results = await Promise.allSettled([
          attempt('raw-reset-token'),
          ...Array.from({ length: 9 }, (_, i) => attempt(`guess-${i}`)),
        ]);
        await new Promise((resolve) => setImmediate(resolve));
        return { results, events };
      };

      const missesAllInvalid = (results: PromiseSettledResult<unknown>[]) =>
        results
          .slice(1)
          .every(
            (r) =>
              r.status === 'rejected' && r.reason instanceof NotFoundException,
          );

      it('resets with the valid code of a mixed burst when it claims the code before the misses land, and counts every miss', async () => {
        const { results, events } = await mixedBurst('reset-claims-first');

        expect(results[0].status).toBe('fulfilled');
        expect(missesAllInvalid(results)).toBe(true);
        expect(authRepository.updateUser).toHaveBeenCalledTimes(1);
        expect(fakeRedis.applied.filter((op) => op === 'charge')).toHaveLength(
          19,
        );
        expect(events).toEqual(['claimed']);
      });

      it('rejects the valid code of a mixed burst when the misses burn it before the reset claims it, and counts every miss', async () => {
        const { results, events } = await mixedBurst('misses-burn-first');

        expect(results[0]).toEqual({
          status: 'rejected',
          reason: new NotFoundException('Invalid reset token'),
        });
        expect(missesAllInvalid(results)).toBe(true);
        expect(authRepository.updateUser).not.toHaveBeenCalled();
        expect(fakeRedis.applied.filter((op) => op === 'charge')).toHaveLength(
          19,
        );
        expect(events).toEqual(['burned']);
      });

      it('clears the counter after a successful reset', async () => {
        stubActiveToken();
        authRepository.findTokenByHashedToken.mockResolvedValue(null);
        for (let i = 0; i < 4; i++) {
          await expect(attempt(`guess-${i}`)).rejects.toThrow(
            NotFoundException,
          );
        }
        authRepository.findTokenByHashedToken.mockResolvedValue(mockResetToken);
        authRepository.updateUser.mockResolvedValue(makeUser());

        await attempt('raw-reset-token');

        expect(fakeRedis.liveKeys()).toEqual([]);
      });
    });
  });

  describe('reset attempt matrix', () => {
    type Presented =
      | 'own-live'
      | 'own-at-expiry'
      | 'own-expired'
      | 'unknown'
      | 'foreign-live'
      | 'foreign-expired';
    type CapState = 'first' | 'last' | 'over';
    type Entry = 'validate' | 'reset';
    type RedisMode =
      | 'up'
      | 'down'
      | 'error'
      | 'slow'
      | 'late'
      | 'offline'
      | 'charge-down'
      | 'charge-error'
      | 'charge-slow'
      | 'charge-late'
      | 'clear-down'
      | 'clear-slow';
    type DbMode =
      | 'ok'
      | 'lookup-fails'
      | 'write-fails'
      | 'sessions-fail'
      | 'cleanup-fails'
      | 'raced';
    type World = { redis: RedisMode; db: DbMode };

    const HEALTHY: World = { redis: 'up', db: 'ok' };
    const WHOLE_LINK: Partial<Record<RedisMode, FakeReply>> = {
      down: 'down',
      error: 'garbage',
      slow: 'slow',
      late: 'late',
    };
    const oneCommand = (prefix: string): FakeReply => {
      if (!world.redis.startsWith(`${prefix}-`)) return 'ok';
      const mode = world.redis.slice(prefix.length + 1);
      return mode === 'error' ? 'garbage' : (mode as FakeReply);
    };
    const readOk = (w: World) =>
      !['down', 'error', 'slow', 'late', 'offline'].includes(w.redis);
    const chargeOutcome = (w: World): 'ok' | 'late' | 'lost' =>
      ['up', 'clear-down', 'clear-slow'].includes(w.redis)
        ? 'ok'
        : ['late', 'charge-late'].includes(w.redis)
          ? 'late'
          : 'lost';
    const backgroundLands = (w: World) =>
      ['up', 'late', 'charge-late', 'clear-down', 'clear-slow'].includes(
        w.redis,
      );
    const clearFails = (w: World) => w.redis.startsWith('clear-');
    const timed = (w: World) =>
      ['slow', 'late', 'charge-slow', 'charge-late', 'clear-slow'].includes(
        w.redis,
      );
    const NOW = new Date('2026-06-01T12:00:00Z').getTime();
    const ownerA = makeUser({ id: 'user-a', email: 'a@example.com' });
    const ownerB = makeUser({ id: 'user-b', email: 'b@example.com' });
    const priorFailures: Record<CapState, number> = {
      first: 0,
      last: 4,
      over: 5,
    };
    const codeFor: Record<Presented, string> = {
      'own-live': 'a-live',
      'own-at-expiry': 'a-now',
      'own-expired': 'a-old',
      unknown: 'no-such-code',
      'foreign-live': 'b-live',
      'foreign-expired': 'b-old',
    };
    const DB_DOWN = 'db unavailable for a@example.com and b@example.com';
    const failuresKey = (code: string) =>
      `password-reset:token-failures:id-${code}`;

    let tokens: Map<string, TokenWithUser>;
    let repoCalls: string[];
    let committed: string[];
    let world: World;

    const seedToken = (code: string, owner: typeof ownerA) =>
      tokens.set(code, {
        ...makeToken({
          id: `id-${code}`,
          userId: owner.id,
          token: `h:${code}`,
          type: TokenType.PASSWORD_RESET,
          expiresAt: new Date(
            NOW +
              (code.endsWith('old') ? -3600_000 : 0) +
              (code.endsWith('live') ? 3600_000 : 0),
          ),
        }),
        user: owner,
      });

    const ownCode = (presented: Presented) =>
      presented === 'own-expired'
        ? 'a-old'
        : presented === 'own-at-expiry'
          ? 'a-now'
          : 'a-live';
    const foreignCode = (presented: Presented) =>
      presented === 'foreign-expired' ? 'b-old' : 'b-live';

    const seedWorld = (presented: Presented) => {
      tokens = new Map();
      committed = [];
      seedToken(ownCode(presented), ownerA);
      seedToken(presented === 'foreign-expired' ? 'b-old' : 'b-live', ownerB);
    };
    const flush = async () => {
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };

    const applyWorld = (w: World) => {
      world = w;
      fakeRedis.online = w.redis !== 'offline';
      const whole = WHOLE_LINK[w.redis];
      fakeRedis.readReply = whole ?? 'ok';
      fakeRedis.chargeReply = whole ?? oneCommand('charge');
      fakeRedis.chargeReplyFor = (key) =>
        key.startsWith('password-reset:account-misses:')
          ? (whole ?? 'ok')
          : undefined;
      fakeRedis.writeReply = whole ?? oneCommand('clear');
    };

    beforeEach(() => {
      tokens = new Map();
      repoCalls = [];
      committed = [];
      world = HEALTHY;
      const users = [ownerA, ownerB];
      const record =
        <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
        (...args: A) => {
          repoCalls.push(name);
          return fn(...args);
        };
      const removeWhere = (match: (t: TokenWithUser) => boolean) => {
        let removed = 0;
        for (const [code, t] of tokens)
          if (match(t)) {
            tokens.delete(code);
            removed++;
          }
        return removed;
      };
      const dbDown = () => Promise.reject(new Error(DB_DOWN));
      (bcrypt.hash as jest.Mock).mockImplementation(
        record('bcrypt.hash', () => Promise.resolve('hashed-password')),
      );
      tokenService.hashResetCode.mockImplementation(
        (code: string) => `h:${code}`,
      );
      authRepository.findUserByEmailIgnoringCase.mockImplementation(
        record('findUserByEmail', (email: string) =>
          Promise.resolve(users.find((u) => u.email === email) ?? null),
        ),
      );
      authRepository.findTokensByUserEmail.mockImplementation(
        record('findTokensByUserEmail', (email: string) =>
          Promise.resolve(
            [...tokens.values()].filter(
              (t) => t.user.email.toLowerCase() === email.trim().toLowerCase(),
            ),
          ),
        ),
      );
      authRepository.findTokenByHashedToken.mockImplementation(
        record('findTokenByHashedToken', (hash: string) => {
          if (world.db === 'lookup-fails') return dbDown();
          const found =
            [...tokens.values()].find((t) => t.token === hash) ?? null;
          if (found && world.db === 'raced') removeWhere((t) => t === found);
          return new Promise((resolve) => setImmediate(() => resolve(found)));
        }),
      );
      authRepository.deleteToken.mockImplementation(
        record('deleteToken', (id: string) => {
          if (world.db === 'cleanup-fails') return dbDown();
          removeWhere((t) => t.id === id);
          return Promise.resolve();
        }),
      );
      authRepository.updateUser.mockImplementation(
        record('updateUser', () => Promise.resolve(ownerA)),
      );
      authRepository.deleteAllUserSessions.mockImplementation(
        record('deleteAllUserSessions', () => Promise.resolve()),
      );
      authRepository.transaction.mockImplementation(
        record('transaction', async (fn) => {
          const snapshot = new Map(tokens);
          const pending: string[] = [];
          const tx = {
            consumeToken: record('tx.consumeToken', (id: string) =>
              Promise.resolve(removeWhere((t) => t.id === id) > 0),
            ),
            updateUser: record('tx.updateUser', () => {
              if (world.db === 'write-fails') return dbDown();
              pending.push('updateUser');
              return Promise.resolve(ownerA);
            }),
            deleteAllUserSessions: record('tx.deleteAllUserSessions', () => {
              if (world.db === 'sessions-fail') return dbDown();
              pending.push('deleteAllUserSessions');
              return Promise.resolve();
            }),
          } as unknown as IAuthRepositoryTransaction;
          try {
            const result = await fn(tx);
            committed.push(...pending);
            return result;
          } catch (error) {
            tokens = snapshot;
            throw error;
          }
        }),
      );
    });

    const statusOf = (work: Promise<unknown>) =>
      work.then(
        () => 200,
        (error: unknown) =>
          error instanceof HttpException ? error.getStatus() : 500,
      );

    const call = (entry: Entry, code: string, email: string) =>
      entry === 'validate'
        ? service.validateResetToken(code, email, { token: code, email })
        : service.resetPassword(code, email, 'NewPass1#', {
            token: code,
            email,
            newPassword: 'NewPass1#',
          });

    const run = async (
      entry: Entry,
      email: string,
      presented: Presented,
      state: CapState,
      w: World = HEALTHY,
      foreignPrior = 0,
    ) => {
      jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate', 'nextTick'] });
      try {
        applyWorld(w);
        seedWorld(presented);
        fakeRedis.reset();
        fakeRedis.seed(failuresKey(ownCode(presented)), priorFailures[state]);
        if (foreignPrior > 0) {
          fakeRedis.seed(failuresKey(foreignCode(presented)), foreignPrior);
        }
        repoCalls = [];
        let preResponseCalls: string[] = [];
        const settled = call(entry, codeFor[presented], email).then(
          (body): { status: number; body: unknown } => {
            preResponseCalls = [...repoCalls];
            return { status: 200, body };
          },
          (error: unknown) => {
            preResponseCalls = [...repoCalls];
            if (!(error instanceof HttpException)) {
              return {
                status: 500,
                body: error instanceof Error ? error.message : error,
              };
            }
            return { status: error.getStatus(), body: error.getResponse() };
          },
        );
        if (timed(w)) {
          await flush();
          await jest.advanceTimersByTimeAsync(5000);
        }
        const outcome = await settled;
        if (w.redis === 'offline') fakeRedis.reconnect();
        await flush();
        if (timed(w)) await jest.advanceTimersByTimeAsync(5000);
        await flush();
        const after = {
          ...outcome,
          preResponseCalls,
          applied: [...fakeRedis.applied],
          remaining: [...tokens.keys()].sort(),
          ownFailures: fakeRedis.failures(failuresKey(ownCode(presented))),
          foreignFailures: fakeRedis.failures(
            failuresKey(foreignCode(presented)),
          ),
          committed: [...committed],
        };
        applyWorld(HEALTHY);
        const followUp = await statusOf(
          call(entry, codeFor['own-live'], 'a@example.com'),
        );
        await flush();
        return { ...after, followUp };
      } finally {
        jest.useRealTimers();
      }
    };

    const NOT_FOUND = new NotFoundException(
      'Invalid reset token',
    ).getResponse();
    const EXPIRED = new UnauthorizedException(
      'Reset token has expired',
    ).getResponse();
    const UNAVAILABLE = new ServiceUnavailableException(
      'Password reset is temporarily unavailable. Try again later.',
    ).getResponse();
    const LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose'] as const;
    const SECRETS = [
      'a@example.com',
      'A@Example.com',
      'b@example.com',
      'ghost@example.com',
      ...Object.values(codeFor),
    ];

    type Expected = {
      status: number;
      body: unknown;
      remaining: string[];
      ownFailures: number | undefined;
      foreignFailures: number | undefined;
      committed: string[];
      followUp: number;
    };

    const outcomeFor = (
      entry: Entry,
      emailOwnsA: boolean,
      presented: Presented,
      state: CapState,
      w: World,
    ): Omit<Expected, 'followUp'> => {
      const own = ownCode(presented);
      const foreign = foreignCode(presented);
      const all = [own, foreign].sort();
      if (w.db === 'cleanup-fails') {
        const healthyDb = outcomeFor(entry, emailOwnsA, presented, state, {
          ...w,
          db: 'ok',
        });
        return {
          ...healthyDb,
          remaining: healthyDb.committed.length > 0 ? [foreign] : all,
        };
      }
      const prior = priorFailures[state];
      if (WHOLE_LINK[w.redis] || w.redis === 'offline') {
        return {
          status: 503,
          body: UNAVAILABLE,
          remaining: all,
          ownFailures: prior,
          foreignFailures: undefined,
          committed: [],
        };
      }
      const isForeign = presented.startsWith('foreign');
      const presentedCode =
        presented === 'unknown' ? undefined : isForeign ? foreign : own;
      const raced = w.db === 'raced';
      const foreignBurned =
        presented === 'foreign-live' &&
        w.db !== 'lookup-fails' &&
        chargeOutcome(w) !== 'ok';
      const left = (codes: string[]) =>
        codes.filter(
          (c) =>
            !(raced && c === presentedCode) &&
            !(foreignBurned && c === foreign),
        );
      const foreignFailures =
        presented === 'foreign-live' &&
        w.db !== 'lookup-fails' &&
        backgroundLands(w)
          ? 1
          : undefined;
      const result = (
        status: number,
        body: unknown,
        remaining: string[],
        ownFailures: number | undefined,
        committed: string[] = [],
      ) => ({
        status,
        body,
        remaining,
        ownFailures,
        foreignFailures,
        committed,
      });
      const missed = (status: number, body: unknown, ownListed: boolean) => {
        const chargesOwn = emailOwnsA && ownListed;
        const charge = chargeOutcome(w);
        if (charge !== 'ok') {
          return result(
            503,
            UNAVAILABLE,
            left(all),
            charge === 'late' && chargesOwn ? prior + 1 : prior,
          );
        }
        if (!chargesOwn) {
          return result(status, body, left(all), prior);
        }
        const failures = prior + 1;
        return result(
          status,
          body,
          failures >= 5 ? left(all).filter((c) => c !== own) : left(all),
          failures,
        );
      };

      if (w.db === 'lookup-fails') {
        return {
          ...result(500, DB_DOWN, all, prior),
          foreignFailures: undefined,
        };
      }
      if (!emailOwnsA || isForeign || presented === 'unknown') {
        return missed(404, NOT_FOUND, true);
      }
      if (presented !== 'own-live') {
        const expired = missed(401, EXPIRED, false);
        return expired.status === 401
          ? { ...expired, remaining: [foreign] }
          : expired;
      }
      if (!readOk(w)) return result(503, UNAVAILABLE, left(all), prior);
      if (prior >= 5) {
        return result(
          404,
          NOT_FOUND,
          left(all).filter((c) => c !== own),
          prior,
        );
      }
      if (entry === 'validate') {
        if (raced) return result(404, NOT_FOUND, left(all), prior);
        return clearFails(w)
          ? result(503, UNAVAILABLE, left(all), prior)
          : result(200, { message: 'Valid reset token' }, left(all), prior);
      }
      if (raced) return result(404, NOT_FOUND, [foreign], prior);
      if (w.db === 'write-fails' || w.db === 'sessions-fail') {
        return result(500, DB_DOWN, all, prior);
      }
      return result(
        200,
        { message: 'Password has been reset successfully' },
        [foreign],
        clearFails(w) ? prior : undefined,
        ['updateUser', 'deleteAllUserSessions'],
      );
    };

    const expectedFor = (
      entry: Entry,
      emailOwnsA: boolean,
      presented: Presented,
      state: CapState,
      w: World,
    ): Expected => {
      const outcome = outcomeFor(entry, emailOwnsA, presented, state, w);
      const followUp =
        outcome.remaining.includes('a-live') && (outcome.ownFailures ?? 0) < 5
          ? 200
          : 404;
      return { ...outcome, followUp };
    };

    const emails = [
      {
        label: 'owner email',
        email: 'a@example.com',
        ownsA: true,
        casing: false,
      },
      {
        label: 'owner email in other casing',
        email: 'A@Example.com',
        ownsA: true,
        casing: true,
      },
      {
        label: 'email with no account',
        email: 'ghost@example.com',
        ownsA: false,
        casing: false,
      },
    ];
    const presentedCases: Presented[] = [
      'own-live',
      'own-at-expiry',
      'own-expired',
      'unknown',
      'foreign-live',
      'foreign-expired',
    ];
    const entries: Entry[] = ['validate', 'reset'];
    const states: CapState[] = ['first', 'last', 'over'];
    const dbModes: DbMode[] = [
      'ok',
      'lookup-fails',
      'write-fails',
      'sessions-fail',
      'cleanup-fails',
      'raced',
    ];
    const redisModes: RedisMode[] = [
      'up',
      'down',
      'error',
      'slow',
      'late',
      'offline',
      'charge-down',
      'charge-error',
      'charge-slow',
      'charge-late',
      'clear-down',
      'clear-slow',
    ];
    const worlds: World[] = redisModes.flatMap((mode) =>
      dbModes.map((db): World => ({ redis: mode, db })),
    );
    const describeWorld = ({ redis: mode, db }: World) =>
      `redis ${mode}, db ${db}`;
    const rows = worlds.flatMap((w) =>
      entries.flatMap((entry) =>
        emails
          .filter(({ casing }) => !casing || w.redis === 'up')
          .flatMap(({ label, email, ownsA }) =>
            states.flatMap((state) =>
              presentedCases
                .filter((p) => ownsA || !p.startsWith('own'))
                .map((presented) => ({
                  entry,
                  label,
                  email,
                  presented,
                  state,
                  world: w,
                  worldLabel: describeWorld(w),
                  expected: expectedFor(entry, ownsA, presented, state, w),
                })),
            ),
          ),
      ),
    );

    it.each(rows)(
      '$worldLabel / $entry: $label, $state attempt, $presented code',
      async ({ entry, email, presented, state, world: w, expected }) => {
        const spies = LOG_LEVELS.map((level) =>
          jest
            .spyOn(Logger.prototype, level)
            .mockImplementation(() => undefined),
        );
        const result = await run(entry, email, presented, state, w);
        const logged = JSON.stringify(spies.map((spy) => spy.mock.calls));
        spies.forEach((spy) => spy.mockRestore());

        if (presented === 'own-live' && state !== 'over' && w.db !== 'raced') {
          expect(result.followUp).toBe(
            result.remaining.includes('a-live') ? 200 : 404,
          );
        }
        for (const secret of SECRETS) expect(logged).not.toContain(secret);
        expect({
          status: result.status,
          body: result.body,
          remaining: result.remaining,
          ownFailures: result.ownFailures,
          foreignFailures: result.foreignFailures,
          committed: result.committed,
          followUp: result.followUp,
        }).toEqual(expected);
      },
    );

    it('keeps a wrong guess whose charge reply is lost: Redis counted it once, the caller gets 503, and the fifth such miss locks the code like any other', async () => {
      const result = await run('validate', 'a@example.com', 'unknown', 'last', {
        redis: 'charge-late',
        db: 'ok',
      });

      expect(result.status).toBe(503);
      expect(result.applied.filter((op) => op === 'charge')).toHaveLength(2);
      expect(result.ownFailures).toBe(5);
      expect(result.followUp).toBe(404);
    });

    it('never writes the code counter for a valid code, so a lost reply cannot lock out a valid code', async () => {
      const result = await run('reset', 'a@example.com', 'own-live', 'last', {
        redis: 'charge-late',
        db: 'write-fails',
      });

      expect(result.status).toBe(500);
      expect(result.applied).toEqual(['charge', 'read', 'check']);
      expect(result.ownFailures).toBe(4);
      expect(result.followUp).toBe(200);
    });

    it('sends no counter command while the client is reconnecting, so nothing replays on reconnect', async () => {
      const result = await run('reset', 'a@example.com', 'unknown', 'last', {
        ...HEALTHY,
        redis: 'offline',
      });

      expect(result.status).toBe(503);
      expect(result.applied).toEqual([]);
    });

    it('never sends a code counter write for a valid code until the reset commits', async () => {
      const result = await run('reset', 'a@example.com', 'own-live', 'last', {
        ...HEALTHY,
        db: 'write-fails',
      });

      expect(result.status).toBe(500);
      expect(result.applied).toEqual(['charge', 'read', 'check']);
      expect(result.followUp).toBe(200);
    });

    it.each(
      entries.flatMap((entry) =>
        emails.flatMap(({ label, email }) =>
          states.map((state) => ({ entry, label, email, state })),
        ),
      ),
    )(
      '$entry: $label, $state attempt answers foreign and unknown codes alike',
      async ({ entry, email, state }) => {
        const answers = [];
        for (const presented of [
          'unknown',
          'foreign-live',
          'foreign-expired',
        ] as Presented[]) {
          const { status, body, preResponseCalls } = await run(
            entry,
            email,
            presented,
            state,
          );
          answers.push({ status, body, preResponseCalls });
        }

        expect(answers[1]).toEqual(answers[0]);
        expect(answers[2]).toEqual(answers[0]);
      },
    );

    it('hashes the new password before claiming the code, then claims, writes and logs out in one transaction', async () => {
      const result = await run('reset', 'a@example.com', 'own-live', 'first');

      expect(result.status).toBe(200);
      expect(result.preResponseCalls).toEqual([
        'findTokenByHashedToken',
        'bcrypt.hash',
        'transaction',
        'tx.consumeToken',
        'tx.updateUser',
        'tx.deleteAllUserSessions',
      ]);
    });

    it('logs a failed token owner charge by error class only', async () => {
      const spies = LOG_LEVELS.map((level) =>
        jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
      );
      const deleteToken = authRepository.deleteToken.getMockImplementation()!;
      authRepository.deleteToken.mockImplementation((id: string) =>
        id.startsWith('id-b')
          ? Promise.reject(
              new Error('db unavailable for b@example.com, code b-live'),
            )
          : deleteToken(id),
      );

      await run(
        'validate',
        'a@example.com',
        'foreign-live',
        'first',
        HEALTHY,
        4,
      );

      const logged = JSON.stringify(spies.map((spy) => spy.mock.calls));
      spies.forEach((spy) => spy.mockRestore());
      expect(logged).toContain('Failed to charge reset token owner (Error)');
      for (const secret of SECRETS) expect(logged).not.toContain(secret);
    });
  });

  describe('guess budget per account', () => {
    const email = 'test@example.com';
    let stored: Map<string, TokenWithUser>;
    let issued = 0;

    const issue = (version: 'v1' | 'v2' = 'v1') => {
      issued += 1;
      const code = String(issued).padStart(version === 'v1' ? 6 : 8, '9');
      stored.set(`keyed-${version}:${code}`, {
        ...liveResetCode({
          id: `code-${issued}`,
          token: `keyed-${version}:${code}`,
          userId: mockUser.id,
        }),
        user: mockUser,
      });
      return code;
    };
    const guessWrong = (times: number, version: 'v1' | 'v2' = 'v1') =>
      Promise.all(
        Array.from({ length: times }, (_, i) =>
          service
            .validateResetToken(`00000${i}`, email, {} as never, version)
            .catch((e: unknown) => e),
        ),
      );
    const sequentialWrong = async (times: number, version: 'v1' | 'v2') => {
      for (let i = 0; i < times; i++) {
        await service
          .validateResetToken(`00000${i}`, email, {} as never, version)
          .catch(() => undefined);
      }
    };

    beforeEach(() => {
      stored = new Map();
      tokenService.hashResetCode.mockImplementation(
        (code: string, version: string) => `keyed-${version}:${code}`,
      );
      tokenService.hashToken.mockImplementation((code) => `unkeyed:${code}`);
      authRepository.findTokenByHashedToken.mockImplementation((hash) =>
        Promise.resolve(stored.get(hash) ?? null),
      );
      authRepository.findTokensByUserEmail.mockImplementation(() =>
        Promise.resolve([...stored.values()]),
      );
      authRepository.deleteToken.mockImplementation((id) => {
        for (const [hash, token] of stored) {
          if (token.id === id) stored.delete(hash);
        }
        return Promise.resolve();
      });
    });

    it('refuses the right code of a new code once 10 guesses were spent on earlier codes', async () => {
      issue();
      await sequentialWrong(5, 'v1');
      issue();
      await sequentialWrong(5, 'v1');
      const third = issue();

      await expectHttpRejection(
        service.validateResetToken(third, email, {} as never, 'v1'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
      await expectHttpRejection(
        service.resetPassword(
          third,
          email,
          'NewPass1#',
          {} as never,
          undefined,
          undefined,
          'v1',
        ),
        NotFoundException,
        404,
        'Invalid reset token',
      );
      expect(resetTx.consumeToken).not.toHaveBeenCalled();
    });

    it('spends one budget across v1 and v2', async () => {
      issue('v1');
      await sequentialWrong(5, 'v1');
      issue('v2');
      await sequentialWrong(5, 'v2');
      const latest = issue('v2');

      await expectHttpRejection(
        service.validateResetToken(latest, email, {} as never, 'v2'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
    });

    it('lets the owner through after 9 wrong guesses and clears the budget on reset', async () => {
      issue();
      await sequentialWrong(4, 'v1');
      issue();
      await sequentialWrong(4, 'v1');
      issue();
      await sequentialWrong(1, 'v1');
      const code = issue();

      await expect(
        service.validateResetToken(code, email, {} as never, 'v1'),
      ).resolves.toEqual({ message: 'Valid reset token' });
      expect(fakeRedis.failures(accountKey(email))).toBe(9);
      await expect(
        service.resetPassword(
          code,
          email,
          'NewPass1#',
          {} as never,
          undefined,
          undefined,
          'v1',
        ),
      ).resolves.toEqual({ message: 'Password has been reset successfully' });
      expect(fakeRedis.failures(accountKey(email))).toBeUndefined();
    });

    it('charges each guess before looking at the code, so the right code racing 10 pending wrong guesses is refused', async () => {
      const code = issue();
      const lookups: (() => void)[] = [];
      let released = false;
      authRepository.findTokenByHashedToken.mockImplementation(
        (hash) =>
          new Promise((resolve) => {
            if (released || hash === `keyed-v1:${code}`) {
              resolve(stored.get(hash) ?? null);
              return;
            }
            lookups.push(() => resolve(null));
          }),
      );
      const pending = guessWrong(10);
      for (let i = 0; i < 50 && lookups.length < 10; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(lookups).toHaveLength(10);

      const right = service
        .validateResetToken(code, email, {} as never, 'v1')
        .then(
          () => 'accepted',
          (e: unknown) => e,
        );
      const outcome = await right;
      released = true;
      lookups.forEach((release) => release());
      await pending;

      expect(outcome).toBeInstanceOf(NotFoundException);
      expect((outcome as NotFoundException).message).toBe(
        'Invalid reset token',
      );
      expect(fakeRedis.failures(accountKey(email))).toBe(10);
    });

    it('lets the owner recover with a new code once the 24-hour window has passed', async () => {
      jest.useFakeTimers({
        now: new Date('2026-12-01T00:00:00Z'),
        doNotFake: ['setImmediate', 'nextTick'],
      });
      issue();
      await sequentialWrong(5, 'v1');
      issue();
      await sequentialWrong(5, 'v1');
      jest.setSystemTime(new Date('2026-12-02T00:00:00.001Z'));
      const code = issue();
      stored.get(`keyed-v1:${code}`)!.expiresAt = new Date(
        '2026-12-03T00:00:00Z',
      );

      await expect(
        service.validateResetToken(code, email, {} as never, 'v1'),
      ).resolves.toEqual({ message: 'Valid reset token' });
    });

    it('answers 503 and does not look at the code when the budget cannot be charged', async () => {
      const code = issue();
      fakeRedis.chargeReply = 'down';

      await expectHttpRejection(
        service.validateResetToken(code, email, {} as never, 'v1'),
        ServiceUnavailableException,
        503,
        'Password reset is temporarily unavailable. Try again later.',
      );
      expect(authRepository.findTokenByHashedToken).not.toHaveBeenCalled();
    });

    it('shares the budget between case and whitespace variants of the email', async () => {
      issue();
      for (let i = 0; i < 10; i++) {
        await service
          .validateResetToken(
            `00000${i}`,
            i % 2 ? ' TEST@example.com ' : 'Test@Example.com',
            {} as never,
            'v1',
          )
          .catch(() => undefined);
      }

      expect(fakeRedis.failures(accountKey(email))).toBe(10);
    });

    describe('when the budget cannot be settled after the code was checked', () => {
      const start = new Date('2026-12-01T00:00:00Z').getTime();
      const spendNine = async () => {
        issue();
        await sequentialWrong(4, 'v1');
        issue();
        await sequentialWrong(4, 'v1');
        issue();
        await sequentialWrong(1, 'v1');
      };
      const issueLive = () => {
        const code = issue();
        stored.get(`keyed-v1:${code}`)!.expiresAt = new Date(
          Date.now() + 86_400_000,
        );
        return code;
      };
      const resetWith = (code: string) =>
        service.resetPassword(
          code,
          email,
          'NewPass1#',
          {} as never,
          undefined,
          undefined,
          'v1',
        );

      beforeEach(() => {
        jest.useFakeTimers({
          now: start,
          doNotFake: ['setImmediate', 'nextTick'],
        });
      });

      it('answers 503 for the right code it cannot release, and frees that charge within a minute', async () => {
        await spendNine();
        const code = issueLive();
        fakeRedis.writeReply = 'down';

        await expectHttpRejection(
          service.validateResetToken(code, email, {} as never, 'v1'),
          ServiceUnavailableException,
          503,
          'Password reset is temporarily unavailable. Try again later.',
        );
        fakeRedis.writeReply = 'ok';
        jest.setSystemTime(start + 60_001);

        await expect(resetWith(code)).resolves.toEqual({
          message: 'Password has been reset successfully',
        });
      });

      it('refuses a retry blocked only by a pending lease without spending a miss, so the right code works once the lease lapses', async () => {
        await spendNine();
        const code = issueLive();
        fakeRedis.writeReply = 'down';
        await expectHttpRejection(
          service.validateResetToken(code, email, {} as never, 'v1'),
          ServiceUnavailableException,
          503,
          'Password reset is temporarily unavailable. Try again later.',
        );
        fakeRedis.writeReply = 'ok';

        await expectHttpRejection(
          service.validateResetToken(code, email, {} as never, 'v1'),
          NotFoundException,
          404,
          'Invalid reset token',
        );
        expect(fakeRedis.failures(accountKey(email))).toBe(9);
        jest.setSystemTime(start + 60_001);

        await expect(
          service.validateResetToken(code, email, {} as never, 'v1'),
        ).resolves.toEqual({ message: 'Valid reset token' });
      });

      it('answers 503 for a wrong code whose miss it cannot record, as it does for a right code', async () => {
        issue();
        let charged = false;
        fakeRedis.chargeReplyFor = (key) => {
          if (key !== accountKey(email)) return undefined;
          if (charged) return 'down';
          charged = true;
          return 'ok';
        };

        await expectHttpRejection(
          service.validateResetToken('000000', email, {} as never, 'v1'),
          ServiceUnavailableException,
          503,
          'Password reset is temporarily unavailable. Try again later.',
        );
      });

      it('answers 503 and changes no password when the lease cannot be checked before the commit', async () => {
        const code = issueLive();
        let writes = 0;
        fakeRedis.chargeReplyFor = (key) => {
          if (key !== accountKey(email)) return undefined;
          writes += 1;
          return writes === 1 ? 'ok' : 'down';
        };

        await expectHttpRejection(
          resetWith(code),
          ServiceUnavailableException,
          503,
          'Password reset is temporarily unavailable. Try again later.',
        );
        expect(resetTx.consumeToken).not.toHaveBeenCalled();
      });

      it('leaves the next code its attempt when the budget cannot be cleared after a reset', async () => {
        await spendNine();
        const code = issueLive();
        fakeRedis.writeReply = 'down';

        await expect(resetWith(code)).resolves.toEqual({
          message: 'Password has been reset successfully',
        });
        fakeRedis.writeReply = 'ok';
        jest.setSystemTime(start + 60_001);
        const next = issueLive();

        await expect(
          service.validateResetToken(next, email, {} as never, 'v1'),
        ).resolves.toEqual({ message: 'Valid reset token' });
      });

      it('drops the counter when a first right code is released, so a later miss opens a full 24-hour window', async () => {
        const code = issueLive();
        await expect(
          service.validateResetToken(code, email, {} as never, 'v1'),
        ).resolves.toEqual({ message: 'Valid reset token' });
        expect(fakeRedis.failures(accountKey(email))).toBeUndefined();

        jest.setSystemTime(start + 23 * 3_600_000);
        issueLive();
        await sequentialWrong(5, 'v1');
        issueLive();
        await sequentialWrong(5, 'v1');
        jest.setSystemTime(start + 24 * 3_600_000 + 1);
        const next = issueLive();

        await expectHttpRejection(
          service.validateResetToken(next, email, {} as never, 'v1'),
          NotFoundException,
          404,
          'Invalid reset token',
        );
      });
    });
    describe('when a lookup outlasts its lease', () => {
      const start = new Date('2026-12-01T00:00:00Z').getTime();
      let held: (() => void)[];
      let slow: boolean;

      beforeEach(() => {
        jest.useFakeTimers({
          now: start,
          doNotFake: ['setImmediate', 'nextTick'],
        });
        held = [];
        slow = true;
        authRepository.findTokenByHashedToken.mockImplementation(
          (hash) =>
            new Promise((resolve) => {
              const answer = () => resolve(stored.get(hash) ?? null);
              if (slow) held.push(answer);
              else answer();
            }),
        );
      });
      const waitForLookups = async (count: number) => {
        for (let i = 0; i < 50 && held.length < count; i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(held).toHaveLength(count);
      };
      const outcome = (work: Promise<unknown>) =>
        work.then(
          () => 200,
          (e: unknown) => (e instanceof HttpException ? e.getStatus() : 500),
        );

      it('gives no verdict to wrong guesses whose lease lapsed, so only 10 per window are answered', async () => {
        issue('v2');
        const late = Array.from({ length: 10 }, (_, i) =>
          outcome(
            service.validateResetToken(`1000000${i}`, email, {} as never, 'v2'),
          ),
        );
        await waitForLookups(10);
        jest.setSystemTime(start + 60_001);
        slow = false;

        const prompt = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            outcome(
              service.validateResetToken(
                `2000000${i}`,
                email,
                {} as never,
                'v2',
              ),
            ),
          ),
        );
        held.forEach((answer) => answer());

        expect(prompt).toEqual(Array(10).fill(404));
        expect(await Promise.all(late)).toEqual(Array(10).fill(503));
        expect(fakeRedis.failures(accountKey(email))).toBe(20);
      });

      it.each(['validate', 'reset'] as const)(
        'answers 503 and changes nothing when %s with the right code outlasts its lease',
        async (entry) => {
          const code = issue('v2');
          stored.get(`keyed-v2:${code}`)!.expiresAt = new Date(
            start + 86_400_000,
          );
          const attempt = outcome(
            entry === 'validate'
              ? service.validateResetToken(code, email, {} as never, 'v2')
              : service.resetPassword(
                  code,
                  email,
                  'NewPass1#',
                  {} as never,
                  undefined,
                  undefined,
                  'v2',
                ),
          );
          await waitForLookups(1);
          jest.setSystemTime(start + 60_001);
          slow = false;
          held.forEach((answer) => answer());

          expect(await attempt).toBe(503);
          expect(resetTx.consumeToken).not.toHaveBeenCalled();
          expect(fakeRedis.failures(accountKey(email))).toBeUndefined();
        },
      );
    });
  });

  describe('API versions', () => {
    const email = 'test@example.com';
    let stored: Map<string, TokenWithUser>;

    const store = (hash: string, id: string) => {
      const token: TokenWithUser = {
        ...liveResetCode({ id, token: hash, userId: mockUser.id }),
        user: mockUser,
      };
      stored.set(hash, token);
      return token;
    };

    beforeEach(() => {
      stored = new Map();
      tokenService.hashResetCode.mockImplementation(
        (code: string, version: string) => `keyed-${version}:${code}`,
      );
      tokenService.hashToken.mockImplementation((code) => `unkeyed:${code}`);
      authRepository.findTokenByHashedToken.mockImplementation((hash) =>
        Promise.resolve(stored.get(hash) ?? null),
      );
      authRepository.findTokensByUserEmail.mockImplementation(() =>
        Promise.resolve([...stored.values()]),
      );
      authRepository.deleteToken.mockImplementation((id) => {
        for (const [hash, token] of stored) {
          if (token.id === id) stored.delete(hash);
        }
        return Promise.resolve();
      });
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);
      authRepository.replaceUserToken.mockResolvedValue(makeToken());
    });

    it.each([
      ['v1', 6],
      ['v2', 8],
    ] as const)(
      'issues a %s code of %i digits stored under that version digest',
      async (version, digits) => {
        await service.requestPasswordReset(
          { email },
          undefined,
          undefined,
          version,
        );

        expect(generateResetCode).toHaveBeenCalledWith(24, digits);
        expect(authRepository.replaceUserToken).toHaveBeenCalledWith(
          expect.objectContaining({
            token: `keyed-${version}:raw-reset-token`,
          }),
        );
      },
    );

    it('issues 8-digit codes when no version is named', async () => {
      await service.requestPasswordReset({ email });

      expect(generateResetCode).toHaveBeenCalledWith(24, 8);
    });

    it.each([
      ['v1', 'v2'],
      ['v2', 'v1'],
    ] as const)(
      'rejects a %s code on %s and counts the try against the cap',
      async (issuedOn, triedOn) => {
        store(`keyed-${issuedOn}:12345678`, 'token-x');

        await expectHttpRejection(
          service.validateResetToken(
            '12345678',
            email,
            { token: '12345678', email },
            triedOn,
          ),
          NotFoundException,
          404,
          'Invalid reset token',
        );
        for (let i = 0; i < 4; i++) {
          await service
            .validateResetToken(`0000000${i}`, email, {} as never, issuedOn)
            .catch(() => undefined);
        }

        await expectHttpRejection(
          service.validateResetToken(
            '12345678',
            email,
            { token: '12345678', email },
            issuedOn,
          ),
          NotFoundException,
          404,
          'Invalid reset token',
        );
        expect(stored.size).toBe(0);
      },
    );

    it('resets with a code v1.6.0 stored under the unkeyed hash on v1', async () => {
      const legacy = store('unkeyed:048213', 'legacy-1');

      await expect(
        service.validateResetToken('048213', email, {} as never, 'v1'),
      ).resolves.toEqual({ message: 'Valid reset token' });
      await expect(
        service.resetPassword(
          '048213',
          email,
          'NewPass1#',
          {} as never,
          undefined,
          undefined,
          'v1',
        ),
      ).resolves.toEqual({ message: 'Password has been reset successfully' });
      expect(resetTx.consumeToken).toHaveBeenCalledWith(legacy.id, email);
    });

    it('prefers the keyed v1 code over an unkeyed match', async () => {
      store('unkeyed:048213', 'legacy-1');
      const keyed = store('keyed-v1:048213', 'keyed-1');

      await service.resetPassword(
        '048213',
        email,
        'NewPass1#',
        {} as never,
        undefined,
        undefined,
        'v1',
      );

      expect(resetTx.consumeToken).toHaveBeenCalledWith(keyed.id, email);
    });

    it('accepts a v1.6.0 code when another account holds the same digits as a keyed v1 code', async () => {
      const other = makeUser({ id: 'user-2', email: 'other@example.com' });
      stored.set('keyed-v1:048213', {
        ...liveResetCode({
          id: 'keyed-other',
          token: 'keyed-v1:048213',
          userId: other.id,
        }),
        user: other,
      });
      const legacy = store('unkeyed:048213', 'legacy-1');

      await expect(
        service.validateResetToken('048213', email, {} as never, 'v1'),
      ).resolves.toEqual({ message: 'Valid reset token' });
      await expect(
        service.resetPassword(
          '048213',
          email,
          'NewPass1#',
          {} as never,
          undefined,
          undefined,
          'v1',
        ),
      ).resolves.toEqual({ message: 'Password has been reset successfully' });
      expect(resetTx.consumeToken).toHaveBeenCalledWith(legacy.id, email);
      expect(
        fakeRedis.failures('password-reset:token-failures:keyed-other'),
      ).toBeUndefined();
    });

    it.each([[undefined], ['v2' as const]])(
      'never looks up the unkeyed hash on v2 (version %s)',
      async (version) => {
        store('unkeyed:048213', 'legacy-1');

        await expectHttpRejection(
          service.validateResetToken('048213', email, {} as never, version),
          NotFoundException,
          404,
          'Invalid reset token',
        );
        expect(tokenService.hashToken).not.toHaveBeenCalled();
      },
    );

    it('burns a v1.6.0 code after 5 wrong guesses on v1', async () => {
      store('unkeyed:048213', 'legacy-1');
      for (let i = 0; i < 5; i++) {
        await service
          .validateResetToken(`00000${i}`, email, {} as never, 'v1')
          .catch(() => undefined);
      }

      await expectHttpRejection(
        service.validateResetToken('048213', email, {} as never, 'v1'),
        NotFoundException,
        404,
        'Invalid reset token',
      );
      expect(authRepository.deleteToken).toHaveBeenCalledWith('legacy-1');
    });
  });

  describe('changePassword', () => {
    beforeEach(() => {
      (bcrypt.compare as jest.Mock).mockImplementation((plain: string) => {
        if (plain === 'OldPassword1#') return Promise.resolve(true);
        return Promise.resolve(false);
      });
      (bcrypt.hash as jest.Mock).mockResolvedValue('new-hashed-password');
    });

    it('should change password successfully', async () => {
      // Arrange
      authRepository.findUserById.mockResolvedValue(mockUser);
      authRepository.transaction.mockImplementation(async (fn) => {
        const tx: jest.Mocked<IAuthRepositoryTransaction> = {
          lockUserForLiveSession: jest.fn(),
          consumeToken: jest.fn(),
          updateUser: jest.fn().mockResolvedValue(makeUser()),
          deleteAllUserSessions: jest.fn(),
          markEmailVerified: jest.fn(),
          deleteOtherSessions: jest.fn().mockResolvedValue(undefined),
          findActiveUserLinkedProviderFields: jest.fn().mockResolvedValue(null),
          unlinkProviderField: jest.fn().mockResolvedValue(undefined),
        };
        return fn(tx);
      });

      // Act
      const result = await service.changePassword(
        'user-1',
        { oldPassword: 'OldPassword1#', newPassword: 'NewPassword1#' },
        'current-session-1',
      );

      // Assert
      expect(result).toEqual({ message: 'Password changed successfully' });
      expect(authRepository.findUserById).toHaveBeenCalledWith('user-1');
    });

    it('should emit password.changed and USER_PASSWORD_CHANGED events', async () => {
      // Arrange
      authRepository.findUserById.mockResolvedValue(mockUser);
      authRepository.transaction.mockImplementation(async (fn) => {
        const tx: jest.Mocked<IAuthRepositoryTransaction> = {
          lockUserForLiveSession: jest.fn(),
          consumeToken: jest.fn(),
          updateUser: jest.fn().mockResolvedValue(makeUser()),
          deleteAllUserSessions: jest.fn(),
          markEmailVerified: jest.fn(),
          deleteOtherSessions: jest.fn().mockResolvedValue(undefined),
          findActiveUserLinkedProviderFields: jest.fn().mockResolvedValue(null),
          unlinkProviderField: jest.fn().mockResolvedValue(undefined),
        };
        return fn(tx);
      });

      // Act
      await service.changePassword(
        'user-1',
        { oldPassword: 'OldPassword1#', newPassword: 'NewPassword1#' },
        'current-session-1',
      );

      // Assert
      expect(eventEmitter.emit).toHaveBeenCalledWith('password.changed', {
        userId: 'user-1',
        email: 'test@example.com',
        userName: 'Test User',
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        AppEvents.USER_PASSWORD_CHANGED,
        expect.objectContaining({
          userId: 'user-1',
          changedAt: expect.any(Date),
          sessionsInvalidated: true,
        }),
      );
    });

    it('should throw NotFoundException when user is not found', async () => {
      // Arrange
      authRepository.findUserById.mockResolvedValue(null);

      // Act & Assert
      await expect(
        service.changePassword(
          'nonexistent-user',
          { oldPassword: 'OldPassword1#', newPassword: 'NewPassword1#' },
          'session-1',
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException when old password is incorrect', async () => {
      // Arrange
      authRepository.findUserById.mockResolvedValue(mockUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      // Act & Assert
      await expect(
        service.changePassword(
          'user-1',
          { oldPassword: 'WrongPassword1#', newPassword: 'NewPassword1#' },
          'session-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when new password is same as old', async () => {
      // Arrange
      authRepository.findUserById.mockResolvedValue(mockUser);
      // First call: oldPassword matches -> true
      // Second call: newPassword matches old hash -> true (same password)
      (bcrypt.compare as jest.Mock)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true);

      // Act & Assert
      await expect(
        service.changePassword(
          'user-1',
          { oldPassword: 'SamePassword1#', newPassword: 'SamePassword1#' },
          'session-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('should use transaction to update password and delete other sessions', async () => {
      // Arrange
      authRepository.findUserById.mockResolvedValue(mockUser);
      const mockTxUpdateUser = jest.fn().mockResolvedValue(makeUser());
      const mockTxDeleteOtherSessions = jest.fn().mockResolvedValue(undefined);
      authRepository.transaction.mockImplementation(async (fn) => {
        const tx: jest.Mocked<IAuthRepositoryTransaction> = {
          lockUserForLiveSession: jest.fn(),
          consumeToken: jest.fn(),
          updateUser: mockTxUpdateUser,
          deleteAllUserSessions: jest.fn(),
          markEmailVerified: jest.fn(),
          deleteOtherSessions: mockTxDeleteOtherSessions,
          findActiveUserLinkedProviderFields: jest.fn().mockResolvedValue(null),
          unlinkProviderField: jest.fn().mockResolvedValue(undefined),
        };
        return fn(tx);
      });

      // Act
      await service.changePassword(
        'user-1',
        { oldPassword: 'OldPassword1#', newPassword: 'NewPassword1#' },
        'current-session-1',
      );

      // Assert
      expect(authRepository.transaction).toHaveBeenCalled();
      expect(mockTxUpdateUser).toHaveBeenCalledWith('user-1', {
        passwordHash: 'new-hashed-password',
      });
      expect(mockTxDeleteOtherSessions).toHaveBeenCalledWith(
        'user-1',
        'current-session-1',
      );
    });
  });

  describe('verifyPassword', () => {
    it('should return true for matching password', async () => {
      // Arrange
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      // Act
      const result = await service.verifyPassword(
        'correctPassword',
        'hashedPassword',
      );

      // Assert
      expect(result).toBe(true);
    });

    it('should return false for non-matching password', async () => {
      // Arrange
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      // Act
      const result = await service.verifyPassword(
        'wrongPassword',
        'hashedPassword',
      );

      // Assert
      expect(result).toBe(false);
    });
  });

  describe('hashPassword', () => {
    it('should return a hashed password', async () => {
      // Arrange
      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-value');

      // Act
      const result = await service.hashPassword('plainPassword');

      // Assert
      expect(result).toBe('hashed-value');
      expect(bcrypt.hash).toHaveBeenCalledWith('plainPassword', 12);
    });

    it('should use salt rounds of 12', async () => {
      // Arrange
      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed');

      // Act
      await service.hashPassword('password');

      // Assert
      expect(bcrypt.hash).toHaveBeenCalledWith('password', 12);
    });
  });
});
