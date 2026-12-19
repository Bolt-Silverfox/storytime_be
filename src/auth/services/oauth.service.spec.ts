import { Test, TestingModule } from '@nestjs/testing';
import { renderLogCalls } from '@/shared/testing/render-log-calls';
import { OAuthService } from './oauth.service';
import {
  BadRequestException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import appleSigninAuth from 'apple-signin-auth';
import { TokenService } from './token.service';
import { PasswordService } from './password.service';
import {
  AUTH_REPOSITORY,
  EmailAlreadyRegisteredError,
  IAuthRepository,
  UserWithProfileAndAvatar,
} from '../repositories';
import { makeUser } from '@/shared/testing/prisma-fixtures';
import { NotificationPreferenceService } from '@/notification/services/notification-preference.service';
import { OAuth2Client } from 'google-auth-library';
import { ConfigService } from '@nestjs/config';
import { Prisma, Role } from '@prisma/client';
import { CACHE_MANAGER } from '@nestjs/cache-manager';

// Mock google-auth-library
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    verifyIdToken: jest.fn(),
  })),
}));

// Mock apple-signin-auth
jest.mock('apple-signin-auth', () => ({
  __esModule: true,
  default: {
    verifyIdToken: jest.fn(),
  },
}));

describe('OAuthService', () => {
  afterEach(() => {
    (appleSigninAuth.verifyIdToken as jest.Mock).mockReset();
  });

  let service: OAuthService;
  let authRepository: jest.Mocked<IAuthRepository>;
  let tokenService: jest.Mocked<TokenService>;
  let passwordService: { hashPassword: jest.Mock };
  let googleClient: { verifyIdToken: jest.Mock };
  let cache: { del: jest.Mock };

  const mockUser: UserWithProfileAndAvatar = {
    ...makeUser({
      passwordHash: 'hashed_password',
      role: Role.parent,
      googleId: 'google-123',
    }),
    profile: null,
    avatar: null,
  };

  beforeEach(async () => {
    const mockAuthRepository = {
      findUserByGoogleId: jest.fn(),
      findUserByAppleId: jest.fn(),
      findUserByEmail: jest.fn(),
      findUserByEmailIgnoringCase: jest.fn(),
      linkGoogleAccountIfUnset: jest.fn().mockResolvedValue({ count: 1 }),
      linkAppleAccountIfUnset: jest.fn().mockResolvedValue({ count: 1 }),
      findUserByIdWithProfile: jest.fn().mockResolvedValue(mockUser),
      updateUser: jest.fn(),
      updateUserWithRelations: jest.fn(),
      createUser: jest.fn(),
      findAvatarByUrl: jest.fn(),
      createAvatar: jest.fn(),
      findAvatarByName: jest.fn(),
      countKidsByParentId: jest.fn(),
    };

    const mockTokenService = {
      createTokenPair: jest.fn(),
    };

    const mockPasswordService = {
      hashPassword: jest.fn().mockResolvedValue('replacement-hash'),
    };

    const mockNotificationPreferenceService = {
      seedDefaultPreferences: jest.fn(),
    };

    googleClient = { verifyIdToken: jest.fn() };
    (OAuth2Client as unknown as jest.Mock).mockImplementation(
      () => googleClient,
    );

    const mockConfigService = {
      get: jest.fn((key: string) => {
        const config: Record<string, string> = {
          GOOGLE_CLIENT_ID: 'test-google-client-id',
        };
        return config[key];
      }),
    };

    cache = { del: jest.fn().mockResolvedValue(true) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OAuthService,
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: AUTH_REPOSITORY, useValue: mockAuthRepository },
        { provide: TokenService, useValue: mockTokenService },
        { provide: PasswordService, useValue: mockPasswordService },
        { provide: ConfigService, useValue: mockConfigService },
        {
          provide: NotificationPreferenceService,
          useValue: mockNotificationPreferenceService,
        },
      ],
    }).compile();

    service = module.get<OAuthService>(OAuthService);
    authRepository = module.get(AUTH_REPOSITORY);
    tokenService = module.get(TokenService);
    passwordService = module.get(PasswordService);
  });

  const unlinkedUser = { ...mockUser, googleId: null, appleId: null };
  const linkRefused = new UnauthorizedException(
    'Sign in with your password to link this provider',
  );

  describe('loginWithGoogleIdToken', () => {
    it('should throw BadRequestException when id_token is missing', async () => {
      await expect(service.loginWithGoogleIdToken('')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should login existing user by googleId', async () => {
      googleClient.verifyIdToken.mockResolvedValue({
        getPayload: () => ({
          sub: 'google-123',
          email: 'test@example.com',
          email_verified: true,
        }),
      });

      authRepository.findUserByGoogleId.mockResolvedValue(mockUser);
      authRepository.countKidsByParentId.mockResolvedValue(2);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });

      const result = await service.loginWithGoogleIdToken('valid-token');

      expect(result).toBeDefined();
      expect(result.jwt).toBe('jwt-token');
      expect(authRepository.findUserByGoogleId).toHaveBeenCalledWith(
        'google-123',
      );
    });

    it('looks up the account by the provider email as sent (trimmed) and creates it lowercased', async () => {
      googleClient.verifyIdToken.mockResolvedValue({
        getPayload: () => ({
          sub: 'google-new',
          email: ' New.User@Example.COM ',
          email_verified: true,
        }),
      });
      authRepository.findUserByGoogleId.mockResolvedValue(null);
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
      authRepository.createUser.mockResolvedValue(mockUser);
      authRepository.countKidsByParentId.mockResolvedValue(0);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });

      await service.loginWithGoogleIdToken('valid-token');

      expect(authRepository.findUserByEmailIgnoringCase).toHaveBeenCalledWith(
        'New.User@Example.COM',
      );
      expect(authRepository.createUser).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'new.user@example.com' }),
      );
    });

    it.each([
      { label: 'false', claim: false },
      { label: 'missing', claim: undefined },
    ])(
      'refuses to link an existing account when Google reports the email as $label',
      async ({ claim }) => {
        googleClient.verifyIdToken.mockResolvedValue({
          getPayload: () => ({
            sub: 'google-attacker',
            email: 'Test@Example.com',
            email_verified: claim,
          }),
        });
        authRepository.findUserByGoogleId.mockResolvedValue(null);
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(
          unlinkedUser,
        );

        await expect(
          service.loginWithGoogleIdToken('valid-token'),
        ).rejects.toEqual(linkRefused);
        expect(authRepository.findUserByEmailIgnoringCase).toHaveBeenCalledWith(
          'Test@Example.com',
        );
        expect(authRepository.linkGoogleAccountIfUnset).not.toHaveBeenCalled();
        expect(authRepository.updateUserWithRelations).not.toHaveBeenCalled();
        expect(authRepository.createUser).not.toHaveBeenCalled();
        expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      },
    );

    it('recovers the avatar by its unique name when the create hits the unique index under a new picture url', async () => {
      googleClient.verifyIdToken.mockResolvedValue({
        getPayload: () => ({
          sub: 'google-123',
          email: 'test@example.com',
          email_verified: true,
          picture: 'https://example.com/p.png',
        }),
      });
      authRepository.findUserByGoogleId.mockResolvedValue({
        ...mockUser,
        avatarId: null,
      });
      authRepository.findAvatarByUrl.mockResolvedValue(null);
      authRepository.findAvatarByName.mockResolvedValue({
        id: 'avatar-winner',
        name: 'oauth_google-123',
        displayName: null,
        url: 'https://example.com/earlier-picture.png',
        isSystemAvatar: false,
        publicId: null,
        createdAt: new Date(),
        isDeleted: false,
        deletedAt: null,
      });
      authRepository.createAvatar.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );
      authRepository.updateUserWithRelations.mockResolvedValue(mockUser);
      authRepository.countKidsByParentId.mockResolvedValue(0);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });

      await service.loginWithGoogleIdToken('valid-token');

      expect(authRepository.updateUserWithRelations).toHaveBeenCalledWith(
        mockUser.id,
        { avatarId: 'avatar-winner' },
      );
      expect(tokenService.createTokenPair).toHaveBeenCalled();
    });

    it('links an existing account when Google reports the email as verified', async () => {
      googleClient.verifyIdToken.mockResolvedValue({
        getPayload: () => ({
          sub: 'google-owner',
          email: 'test@example.com',
          email_verified: true,
        }),
      });
      authRepository.findUserByGoogleId.mockResolvedValue(null);
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue(
        unlinkedUser,
      );
      authRepository.updateUserWithRelations.mockResolvedValue(mockUser);
      authRepository.countKidsByParentId.mockResolvedValue(0);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });

      await service.loginWithGoogleIdToken('valid-token');

      expect(authRepository.linkGoogleAccountIfUnset).toHaveBeenCalledWith(
        mockUser.id,
        'google-owner',
        {
          verifiedEmail: 'test@example.com',
        },
      );
      expect(tokenService.createTokenPair).toHaveBeenCalled();
    });
  });

  describe('linking by verified email to an account already linked to the provider', () => {
    const verifiedProviderLogin = (provider: 'google' | 'apple') =>
      provider === 'google'
        ? (googleClient.verifyIdToken.mockResolvedValue({
            getPayload: () => ({
              sub: 'google-new',
              email: 'test@example.com',
              email_verified: true,
            }),
          }),
          service.loginWithGoogleIdToken('valid-token'))
        : ((appleSigninAuth.verifyIdToken as jest.Mock).mockResolvedValue({
            sub: 'apple-new',
            email: 'test@example.com',
            email_verified: 'true',
          }),
          service.loginWithAppleIdToken('valid-token'));

    beforeEach(() => {
      authRepository.findUserByGoogleId.mockResolvedValue(null);
      authRepository.findUserByAppleId.mockResolvedValue(null);
      authRepository.updateUserWithRelations.mockResolvedValue(mockUser);
      authRepository.countKidsByParentId.mockResolvedValue(0);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });
    });

    it.each([
      ['google', { googleId: 'google-old' }],
      ['apple', { appleId: 'apple-old' }],
    ] as const)(
      'refuses a new %s subject without changing the existing link',
      async (provider, link) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
          ...mockUser,
          ...link,
        });

        await expect(verifiedProviderLogin(provider)).rejects.toEqual(
          linkRefused,
        );

        expect(authRepository.linkGoogleAccountIfUnset).not.toHaveBeenCalled();
        expect(authRepository.linkAppleAccountIfUnset).not.toHaveBeenCalled();
        expect(authRepository.updateUserWithRelations).not.toHaveBeenCalled();
        expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      },
    );

    it.each(['google', 'apple'] as const)(
      'refuses a %s link that another sign-in set first',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(
          unlinkedUser,
        );
        authRepository.linkGoogleAccountIfUnset.mockResolvedValue({ count: 0 });
        authRepository.linkAppleAccountIfUnset.mockResolvedValue({ count: 0 });

        await expect(verifiedProviderLogin(provider)).rejects.toEqual(
          linkRefused,
        );

        expect(
          provider === 'google'
            ? authRepository.linkGoogleAccountIfUnset
            : authRepository.linkAppleAccountIfUnset,
        ).toHaveBeenCalledWith(unlinkedUser.id, `${provider}-new`, {
          verifiedEmail: 'test@example.com',
        });
        expect(authRepository.updateUserWithRelations).not.toHaveBeenCalled();
        expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      },
    );

    it.each(['google', 'apple'] as const)(
      'links %s and verifies the email in one write, with no follow-up account write',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
          ...unlinkedUser,
          isEmailVerified: false,
        });

        await verifiedProviderLogin(provider);

        expect(
          provider === 'google'
            ? authRepository.linkGoogleAccountIfUnset
            : authRepository.linkAppleAccountIfUnset,
        ).toHaveBeenCalledWith(unlinkedUser.id, `${provider}-new`, {
          verifiedEmail: 'test@example.com',
          replacementPasswordHash: 'replacement-hash',
        });
        expect(authRepository.updateUserWithRelations).not.toHaveBeenCalled();
        expect(authRepository.findUserByIdWithProfile).toHaveBeenCalledWith(
          unlinkedUser.id,
        );
        expect(tokenService.createTokenPair).toHaveBeenCalled();
      },
    );

    it.each(['google', 'apple'] as const)(
      'drops the cached kid list after a %s link reclaims an unverified account',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
          ...unlinkedUser,
          isEmailVerified: false,
        });

        await verifiedProviderLogin(provider);

        expect(cache.del).toHaveBeenCalledWith(`user:${unlinkedUser.id}:kids`);
        const linked =
          provider === 'google'
            ? authRepository.linkGoogleAccountIfUnset
            : authRepository.linkAppleAccountIfUnset;
        expect(cache.del.mock.invocationCallOrder[0]).toBeGreaterThan(
          linked.mock.invocationCallOrder[0],
        );
      },
    );

    it.each(['google', 'apple'] as const)(
      'keeps the cached kid list when %s links a verified account',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(
          unlinkedUser,
        );

        await verifiedProviderLogin(provider);

        expect(cache.del).not.toHaveBeenCalled();
      },
    );

    it('keeps the cached kid list when the reclaim link is refused', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...unlinkedUser,
        isEmailVerified: false,
      });
      authRepository.linkGoogleAccountIfUnset.mockResolvedValue({ count: 0 });

      await expect(verifiedProviderLogin('google')).rejects.toEqual(
        linkRefused,
      );

      expect(cache.del).not.toHaveBeenCalled();
    });

    it('still signs the owner in and logs when the kid list cannot be dropped', async () => {
      const logged = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...unlinkedUser,
        isEmailVerified: false,
      });
      cache.del.mockRejectedValue(new Error('redis down'));

      await verifiedProviderLogin('google');

      expect(tokenService.createTokenPair).toHaveBeenCalled();
      expect(renderLogCalls(logged.mock.calls)).toContain(
        `Could not drop the cached kid list of reclaimed account ${unlinkedUser.id}: redis down`,
      );
      logged.mockRestore();
    });

    it.each(['google', 'apple'] as const)(
      'issues no session and makes no other write when the %s link write fails',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(
          unlinkedUser,
        );
        authRepository.linkGoogleAccountIfUnset.mockRejectedValue(
          new Error('db down'),
        );
        authRepository.linkAppleAccountIfUnset.mockRejectedValue(
          new Error('db down'),
        );

        await expect(verifiedProviderLogin(provider)).rejects.toThrow(
          'db down',
        );

        expect(authRepository.updateUserWithRelations).not.toHaveBeenCalled();
        expect(authRepository.createUser).not.toHaveBeenCalled();
        expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      },
    );

    it.each(['google', 'apple'] as const)(
      'signs in a %s subject that a concurrent sign-in linked to the same account first',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(
          unlinkedUser,
        );
        authRepository.linkGoogleAccountIfUnset.mockResolvedValue({ count: 0 });
        authRepository.linkAppleAccountIfUnset.mockResolvedValue({ count: 0 });
        const winner = { ...mockUser, id: unlinkedUser.id };
        (provider === 'google'
          ? authRepository.findUserByGoogleId
          : authRepository.findUserByAppleId
        )
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(winner);

        await verifiedProviderLogin(provider);

        expect(tokenService.createTokenPair).toHaveBeenCalledWith(
          expect.objectContaining({ id: unlinkedUser.id }),
        );
        expect(authRepository.updateUserWithRelations).not.toHaveBeenCalled();
      },
    );

    it.each(['google', 'apple'] as const)(
      'signs in the account a concurrent first %s sign-in created when this create hits the unique index',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
        authRepository.createUser.mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test',
          }),
        );
        (provider === 'google'
          ? authRepository.findUserByGoogleId
          : authRepository.findUserByAppleId
        )
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(mockUser);

        await verifiedProviderLogin(provider);

        expect(tokenService.createTokenPair).toHaveBeenCalledWith(
          expect.objectContaining({ id: mockUser.id }),
        );
      },
    );

    it.each([
      [
        'the unique index',
        () =>
          new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test',
          }),
      ],
      ['a case-variant account', () => new EmailAlreadyRegisteredError()],
    ])(
      'refuses with the link message when a first sign-in create meets %s and no account holds the subject',
      async (_cause, taken) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
        authRepository.createUser.mockRejectedValue(taken());

        await expect(verifiedProviderLogin('google')).rejects.toEqual(
          linkRefused,
        );
        expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      },
    );

    it.each(['google', 'apple'] as const)(
      'links %s to an already verified account without hashing a replacement password',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
          ...unlinkedUser,
          isEmailVerified: true,
        });

        await verifiedProviderLogin(provider);

        expect(passwordService.hashPassword).not.toHaveBeenCalled();
        expect(
          provider === 'google'
            ? authRepository.linkGoogleAccountIfUnset
            : authRepository.linkAppleAccountIfUnset,
        ).toHaveBeenCalledWith(unlinkedUser.id, `${provider}-new`, {
          verifiedEmail: 'test@example.com',
        });
      },
    );

    it.each(['google', 'apple'] as const)(
      'hands the %s link a fresh random password hash to replace an unverified registrant password',
      async (provider) => {
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
          ...unlinkedUser,
          isEmailVerified: false,
        });

        await verifiedProviderLogin(provider);

        const [secret] = passwordService.hashPassword.mock.calls[0];
        expect(secret).toMatch(/^[0-9a-f]{32}$/);
        expect(
          provider === 'google'
            ? authRepository.linkGoogleAccountIfUnset
            : authRepository.linkAppleAccountIfUnset,
        ).toHaveBeenCalledWith(unlinkedUser.id, `${provider}-new`, {
          verifiedEmail: 'test@example.com',
          replacementPasswordHash: 'replacement-hash',
        });
      },
    );

    it('refuses to link an existing account when the web google redirect reports the email unverified', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...unlinkedUser,
        isEmailVerified: false,
      });

      await expect(
        service.handleGoogleOAuthPayload({
          providerId: 'google-new',
          email: 'test@example.com',
          emailVerified: false,
          provider: 'google',
        }),
      ).rejects.toEqual(linkRefused);

      expect(authRepository.linkGoogleAccountIfUnset).not.toHaveBeenCalled();
      expect(tokenService.createTokenPair).not.toHaveBeenCalled();
    });

    it('hands the web google redirect link a replacement password hash too', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...unlinkedUser,
        isEmailVerified: false,
      });

      await service.handleGoogleOAuthPayload({
        providerId: 'google-new',
        email: 'test@example.com',
        emailVerified: true,
        provider: 'google',
      });

      expect(authRepository.linkGoogleAccountIfUnset).toHaveBeenCalledWith(
        unlinkedUser.id,
        'google-new',
        {
          verifiedEmail: 'test@example.com',
          replacementPasswordHash: 'replacement-hash',
        },
      );
    });

    it('links Apple to an account that has only a Google link', async () => {
      authRepository.findUserByEmailIgnoringCase.mockResolvedValue({
        ...mockUser,
        googleId: 'google-old',
      });

      await verifiedProviderLogin('apple');

      expect(authRepository.linkAppleAccountIfUnset).toHaveBeenCalledWith(
        mockUser.id,
        'apple-new',
        {
          verifiedEmail: 'test@example.com',
        },
      );
      expect(authRepository.linkGoogleAccountIfUnset).not.toHaveBeenCalled();
      expect(tokenService.createTokenPair).toHaveBeenCalled();
    });
  });

  describe('accounts stored with mixed-case emails', () => {
    it('links the existing mixed-case account instead of creating a lowercase duplicate', async () => {
      const stored = {
        ...mockUser,
        googleId: null,
        email: 'Mixed.Case@Example.com',
      };
      googleClient.verifyIdToken.mockResolvedValue({
        getPayload: () => ({
          sub: 'google-owner',
          email: 'mixed.case@example.com',
          email_verified: true,
        }),
      });
      authRepository.findUserByGoogleId.mockResolvedValue(null);
      authRepository.findUserByEmail.mockImplementation((email: string) =>
        Promise.resolve(email === stored.email ? stored : null),
      );
      authRepository.findUserByEmailIgnoringCase.mockImplementation(
        (email: string) =>
          Promise.resolve(
            email.toLowerCase() === stored.email.toLowerCase() ? stored : null,
          ),
      );
      authRepository.updateUserWithRelations.mockResolvedValue(stored);
      authRepository.countKidsByParentId.mockResolvedValue(0);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });

      await service.loginWithGoogleIdToken('valid-token');

      expect(authRepository.linkGoogleAccountIfUnset).toHaveBeenCalledWith(
        stored.id,
        'google-owner',
        {
          verifiedEmail: 'mixed.case@example.com',
        },
      );
      expect(authRepository.createUser).not.toHaveBeenCalled();
    });
  });

  it('refuses an unverified account found by subject even if the avatar write returns it verified', async () => {
    googleClient.verifyIdToken.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-123',
        email: 'test@example.com',
        email_verified: true,
        picture: 'https://example.com/new.png',
      }),
    });
    authRepository.findUserByGoogleId.mockResolvedValue({
      ...mockUser,
      isEmailVerified: false,
    });
    authRepository.findAvatarByUrl.mockResolvedValue({
      id: 'avatar-new',
    } as Awaited<ReturnType<IAuthRepository['findAvatarByUrl']>>);
    authRepository.updateUserWithRelations.mockResolvedValue({
      ...mockUser,
      isEmailVerified: true,
    });

    await expect(service.loginWithGoogleIdToken('valid-token')).rejects.toThrow(
      BadRequestException,
    );
    expect(tokenService.createTokenPair).not.toHaveBeenCalled();
  });

  describe('first-time sign-in without a verified provider email', () => {
    it.each([
      ['google', false],
      ['google', undefined],
      ['apple', 'false'],
      ['apple', undefined],
    ] as const)(
      'refuses a new %s account whose email_verified claim is %s without storing the subject',
      async (provider, claim) => {
        authRepository.findUserByGoogleId.mockResolvedValue(null);
        authRepository.findUserByAppleId.mockResolvedValue(null);
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(null);
        const login =
          provider === 'google'
            ? (googleClient.verifyIdToken.mockResolvedValue({
                getPayload: () => ({
                  sub: 'google-new',
                  email: 'new@example.com',
                  email_verified: claim,
                }),
              }),
              service.loginWithGoogleIdToken('valid-token'))
            : ((appleSigninAuth.verifyIdToken as jest.Mock).mockResolvedValue({
                sub: 'apple-new',
                email: 'new@example.com',
                email_verified: claim,
              }),
              service.loginWithAppleIdToken('valid-token'));

        await expect(login).rejects.toEqual(
          new BadRequestException(
            'Your email is not verified with the sign-in provider. Verify it there or choose another sign-in method.',
          ),
        );
        expect(authRepository.createUser).not.toHaveBeenCalled();
        expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      },
    );
  });

  describe('loginWithAppleIdToken', () => {
    it.each([
      ['missing', undefined],
      ['empty', ''],
    ])(
      'refuses a first-time Apple sign-in whose email is %s before any account lookup or create',
      async (_label, email) => {
        (appleSigninAuth.verifyIdToken as jest.Mock).mockResolvedValue({
          sub: 'apple-new',
          email,
          email_verified: 'true',
        });
        authRepository.findUserByAppleId.mockResolvedValue(null);

        await expect(
          service.loginWithAppleIdToken('valid-token'),
        ).rejects.toEqual(
          new BadRequestException('An email address is required to sign in'),
        );
        expect(
          authRepository.findUserByEmailIgnoringCase,
        ).not.toHaveBeenCalled();
        expect(authRepository.createUser).not.toHaveBeenCalled();
      },
    );

    it('signs in a linked Apple subject whose token carries no email', async () => {
      (appleSigninAuth.verifyIdToken as jest.Mock).mockResolvedValue({
        sub: 'apple-linked',
      });
      authRepository.findUserByAppleId.mockResolvedValue(mockUser);
      authRepository.countKidsByParentId.mockResolvedValue(0);
      tokenService.createTokenPair.mockResolvedValue({
        jwt: 'jwt-token',
        refreshToken: 'refresh-token',
      });

      await service.loginWithAppleIdToken('valid-token');

      expect(tokenService.createTokenPair).toHaveBeenCalled();
      expect(authRepository.findUserByEmailIgnoringCase).not.toHaveBeenCalled();
    });

    it.each([
      { label: "'false'", claim: 'false' },
      { label: 'missing', claim: undefined },
    ])(
      'refuses to link an existing account when Apple reports the email as $label',
      async ({ claim }) => {
        (appleSigninAuth.verifyIdToken as jest.Mock).mockResolvedValue({
          sub: 'apple-attacker',
          email: 'test@example.com',
          email_verified: claim,
        });
        authRepository.findUserByAppleId.mockResolvedValue(null);
        authRepository.findUserByEmailIgnoringCase.mockResolvedValue(mockUser);

        await expect(
          service.loginWithAppleIdToken('valid-token'),
        ).rejects.toEqual(linkRefused);
        expect(authRepository.findUserByEmailIgnoringCase).toHaveBeenCalledWith(
          'test@example.com',
        );
        expect(authRepository.linkAppleAccountIfUnset).not.toHaveBeenCalled();
        expect(authRepository.updateUserWithRelations).not.toHaveBeenCalled();
        expect(tokenService.createTokenPair).not.toHaveBeenCalled();
      },
    );
  });

  describe('verification failure logging', () => {
    const idToken = 'eyJsentinel.header.signature';
    const email = 'kid.parent@example.com';
    let logged: unknown[][];

    beforeEach(() => {
      logged = [];
      for (const level of ['log', 'error', 'warn', 'debug'] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((...args: unknown[]) => {
            logged.push(args);
          });
      }
    });

    afterEach(() => jest.restoreAllMocks());

    it('logs neither the Google id_token nor its payload', async () => {
      googleClient.verifyIdToken.mockRejectedValue(
        new Error(`Token used too late: {"email":"${email}"} ${idToken}`),
      );

      await expect(service.loginWithGoogleIdToken(idToken)).rejects.toThrow(
        'Invalid Google id_token',
      );

      expect(logged.length).toBeGreaterThan(0);
      expect(renderLogCalls(logged)).not.toContain(idToken);
      expect(renderLogCalls(logged)).not.toContain(email);
    });

    it('logs neither the Apple id_token nor its payload', async () => {
      (appleSigninAuth.verifyIdToken as jest.Mock).mockRejectedValue(
        new Error(`jwt rejected for ${email}: ${idToken}`),
      );

      await expect(service.loginWithAppleIdToken(idToken)).rejects.toThrow(
        'Invalid Apple id_token',
      );

      expect(logged.length).toBeGreaterThan(0);
      expect(renderLogCalls(logged)).not.toContain(idToken);
      expect(renderLogCalls(logged)).not.toContain(email);
    });
  });
});
