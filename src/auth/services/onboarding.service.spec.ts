import { ResourceAlreadyExistsException } from '@/shared/exceptions';
import { Test, TestingModule } from '@nestjs/testing';
import { OnboardingService } from './onboarding.service';
import { Logger, NotFoundException } from '@nestjs/common';
import { renderLogCalls } from '@/shared/testing/render-log-calls';
import {
  AUTH_REPOSITORY,
  EmailAlreadyRegisteredError,
  IAuthRepository,
  UserWithLearningExpectations,
  UserWithProfileAndAvatar,
} from '../repositories';
import { makeProfile, makeUser } from '@/shared/testing/prisma-fixtures';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import { EmailVerificationService } from './email-verification.service';
import { Prisma, Role, OnboardingStatus } from '@prisma/client';

describe('OnboardingService', () => {
  let service: OnboardingService;
  let authRepository: jest.Mocked<IAuthRepository>;
  let passwordService: jest.Mocked<PasswordService>;
  let tokenService: jest.Mocked<TokenService>;
  let eventEmitter: jest.Mocked<EventEmitter2>;
  let emailVerificationService: jest.Mocked<EmailVerificationService>;

  // Satisfies both shapes the repository mocks return: the profile/avatar
  // variant and the learning-expectations variant.
  const mockUser: UserWithProfileAndAvatar & UserWithLearningExpectations = {
    ...makeUser({
      role: Role.parent,
      onboardingStatus: OnboardingStatus.email_verified,
    }),
    profile: makeProfile({
      language: null,
      languageCode: null,
      country: 'NG',
    }),
    avatar: null,
    learningExpectations: [],
  };

  const mockProfile = makeProfile({
    language: 'English',
    languageCode: 'en',
    country: 'NG',
  });

  beforeEach(async () => {
    const mockAuthRepository = {
      findUserByEmail: jest.fn(),
      findUserByEmailIgnoringCase: jest.fn(),
      findUserByIdWithProfile: jest.fn(),
      findUserByIdWithLearningExpectations: jest.fn(),
      findLearningExpectationsByIds: jest.fn(),
      createUserLearningExpectations: jest.fn(),
      updateUserPreferredCategories: jest.fn(),
      updateProfile: jest.fn(),
      findAvatarByUrl: jest.fn(),
      createAvatar: jest.fn(),
      findAvatarByName: jest.fn(),
      updateUser: jest.fn(),
      countKidsByParentId: jest.fn(),
      findActiveLearningExpectations: jest.fn(),
      upsertProfile: jest.fn(),
      createProfile: jest.fn(),
      createUser: jest.fn(),
    };

    const mockPasswordService = {
      hashPassword: jest.fn(),
    };

    const mockTokenService = {
      createTokenPair: jest.fn(),
    };

    const mockEventEmitter = {
      emit: jest.fn(),
    };

    const mockConfigService = {
      get: jest.fn(),
    };

    const mockEmailVerificationService = {
      sendEmailVerification: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OnboardingService,
        { provide: AUTH_REPOSITORY, useValue: mockAuthRepository },
        { provide: PasswordService, useValue: mockPasswordService },
        { provide: TokenService, useValue: mockTokenService },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        { provide: ConfigService, useValue: mockConfigService },
        {
          provide: EmailVerificationService,
          useValue: mockEmailVerificationService,
        },
      ],
    }).compile();

    service = module.get<OnboardingService>(OnboardingService);
    authRepository = module.get(AUTH_REPOSITORY);
    passwordService = module.get(PasswordService);
    tokenService = module.get(TokenService);
    eventEmitter = module.get(EventEmitter2);
    emailVerificationService = module.get(EmailVerificationService);
  });

  describe('register', () => {
    it('refuses a lowercase sign-up when an account is stored with a mixed-case form of the email', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...mockUser,
        email: 'Test@Example.com',
      });

      await expect(
        service.register({
          fullName: 'Test User',
          email: 'test@example.com',
          password: 'password123',
        }),
      ).rejects.toThrow(ResourceAlreadyExistsException);
      expect(authRepository.createUser).not.toHaveBeenCalled();
    });

    it('answers a registration that loses a race to a case-variant sign-up like a duplicate email', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      passwordService.hashPassword.mockResolvedValue('hashed_password');
      authRepository.createUser.mockRejectedValue(
        new EmailAlreadyRegisteredError(),
      );

      await expect(
        service.register({
          fullName: 'Test User',
          email: 'test@example.com',
          password: 'password123',
        }),
      ).rejects.toThrow(ResourceAlreadyExistsException);
      expect(tokenService.createTokenPair).not.toHaveBeenCalled();
    });

    it('should register a new user successfully', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      passwordService.hashPassword.mockResolvedValue('hashed_password');
      authRepository.createUser.mockResolvedValue(mockUser);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });

      const result = await service.register({
        fullName: 'Test User',
        email: 'test@example.com',
        password: 'password123',
      });

      expect(result).toBeDefined();
      expect(authRepository.createUser).toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalled();
      expect(tokenService.createTokenPair).toHaveBeenCalledWith(
        mockUser,
        'hashed_password',
      );
    });
  });

  describe('registerV2', () => {
    const dto = {
      email: 'new@example.com',
      password: 'Sup3rSecret#pw',
      fullName: 'New Parent',
    };

    it('creates a marked account, sends the code and returns no tokens', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      passwordService.hashPassword.mockResolvedValue('hashed');
      authRepository.createUser.mockResolvedValue(mockUser);

      const result = await service.registerV2(dto);

      expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      expect(authRepository.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          email: dto.email,
          passwordHash: 'hashed',
          verifyFirstRegisteredAt: expect.any(Date),
        }),
      );
      expect(
        emailVerificationService.sendEmailVerification,
      ).toHaveBeenCalledWith(mockUser.email);
      expect(result).toEqual({
        user: expect.objectContaining({ email: mockUser.email }),
        requiresEmailVerification: true,
      });
      expect(result).not.toHaveProperty('jwt');
      expect(result).not.toHaveProperty('refreshToken');
    });

    it('refuses an email that is already registered in any case', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...mockUser,
        email: 'NEW@example.com',
      });

      await expect(service.registerV2(dto)).rejects.toThrow(
        ResourceAlreadyExistsException,
      );
      expect(authRepository.createUser).not.toHaveBeenCalled();
    });

    it('does not mark accounts created through v1 register', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      passwordService.hashPassword.mockResolvedValue('hashed');
      authRepository.createUser.mockResolvedValue(mockUser);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'j',
        refreshToken: 'r',
      });

      const result = await service.register(dto);

      expect(authRepository.createUser).toHaveBeenCalledWith(
        expect.not.objectContaining({
          verifyFirstRegisteredAt: expect.anything(),
        }),
      );
      expect(result).toMatchObject({ jwt: 'j', refreshToken: 'r' });
    });
  });

  describe('completeProfile', () => {
    it('should complete profile successfully', async () => {
      authRepository.findUserByIdWithProfile.mockResolvedValue(mockUser);
      authRepository.updateProfile.mockResolvedValue(mockProfile);
      authRepository.findUserByIdWithLearningExpectations.mockResolvedValue(
        mockUser,
      );
      authRepository.countKidsByParentId.mockResolvedValue(2);

      const result = await service.completeProfile('user-1', {
        language: 'English',
        languageCode: 'en',
      });

      expect(result).toBeDefined();
      expect(authRepository.updateProfile).toHaveBeenCalled();
    });

    it('uses the avatar already stored under its unique name when the create conflicts on a new image url', async () => {
      authRepository.findUserByIdWithProfile.mockResolvedValue(mockUser);
      authRepository.updateProfile.mockResolvedValue(mockProfile);
      authRepository.findUserByIdWithLearningExpectations.mockResolvedValue(
        mockUser,
      );
      authRepository.countKidsByParentId.mockResolvedValue(0);
      authRepository.findAvatarByUrl.mockResolvedValue(null);
      authRepository.createAvatar.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );
      authRepository.findAvatarByName.mockResolvedValue({
        id: 'avatar-existing',
        name: 'user_user-1',
        displayName: null,
        url: 'https://example.com/earlier.png',
        isSystemAvatar: false,
        publicId: null,
        createdAt: new Date(),
        isDeleted: false,
        deletedAt: null,
      });

      await service.completeProfile('user-1', {
        language: 'English',
        profileImageUrl: 'https://example.com/new.png',
      });

      expect(authRepository.findAvatarByName).toHaveBeenCalledWith(
        'user_user-1',
      );
      expect(authRepository.updateUser).toHaveBeenCalledWith('user-1', {
        avatarId: 'avatar-existing',
      });
    });

    it('should throw NotFoundException when user does not exist', async () => {
      authRepository.findUserByIdWithProfile.mockResolvedValue(null);

      await expect(
        service.completeProfile('nonexistent-user', { language: 'en' }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('updateProfile', () => {
    it('should update profile successfully', async () => {
      authRepository.findUserByIdWithProfile.mockResolvedValue(mockUser);
      authRepository.upsertProfile.mockResolvedValue(mockProfile);
      authRepository.findUserByIdWithLearningExpectations.mockResolvedValue(
        mockUser,
      );
      authRepository.countKidsByParentId.mockResolvedValue(2);

      const result = await service.updateProfile('user-1', {
        country: 'US',
        language: 'English',
      });

      expect(result).toBeDefined();
      expect(authRepository.upsertProfile).toHaveBeenCalled();
    });
  });
  describe('register when the verification email cannot be issued', () => {
    it('logs no part of the failure that could carry the email', async () => {
      const logged: unknown[][] = [];
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation((...args: unknown[]) => {
          logged.push(args);
        });
      authRepository.findUserByEmail.mockResolvedValue(null);
      passwordService.hashPassword.mockResolvedValue('hashed_password');
      authRepository.createUser.mockResolvedValue(mockUser);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });
      emailVerificationService.sendEmailVerification.mockRejectedValue(
        new Error(
          'Invalid `findUnique()` invocation: { email: "test@example.com" }',
        ),
      );

      await service.register({
        fullName: 'Test User',
        email: 'test@example.com',
        password: 'password123',
      });

      expect(logged.length).toBeGreaterThan(0);
      expect(renderLogCalls(logged)).not.toContain('test@example.com');
      errorSpy.mockRestore();
    });
  });
});
