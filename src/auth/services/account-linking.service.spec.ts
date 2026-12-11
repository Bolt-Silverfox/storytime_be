import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccountLinkingService } from './account-linking.service';
import appleSigninAuth from 'apple-signin-auth';
import {
  AUTH_REPOSITORY,
  ProviderLinkSessionRevokedError,
} from '../repositories';

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    verifyIdToken: jest.fn().mockResolvedValue({
      getPayload: () => ({ sub: 'google-1' }),
    }),
  })),
}));

jest.mock('apple-signin-auth', () => ({
  __esModule: true,
  default: { verifyIdToken: jest.fn() },
}));

describe('AccountLinkingService', () => {
  let service: AccountLinkingService;
  let authRepository: {
    findActiveUserById: jest.Mock;
    findUserLinkedAccountInfo: jest.Mock;
    linkGoogleAccountIfUnset: jest.Mock;
    linkAppleAccountIfUnset: jest.Mock;
    transaction: jest.Mock;
  };

  beforeEach(async () => {
    const mockAuthRepository = {
      findActiveUserById: jest.fn(),
      findUserLinkedAccountInfo: jest.fn(),
      linkGoogleAccountIfUnset: jest.fn(),
      linkAppleAccountIfUnset: jest.fn(),
      transaction: jest.fn(),
    };

    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccountLinkingService,
        { provide: AUTH_REPOSITORY, useValue: mockAuthRepository },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(
              (key: string) =>
                ({ APPLE_CLIENT_ID: 'apple-client', GOOGLE_CLIENT_ID: 'g' })[
                  key
                ],
            ),
          },
        },
      ],
    }).compile();

    service = module.get<AccountLinkingService>(AccountLinkingService);
    authRepository = module.get(AUTH_REPOSITORY);
  });

  describe('getLinkedAccounts', () => {
    it('should throw NotFoundException when user does not exist', async () => {
      authRepository.findUserLinkedAccountInfo.mockResolvedValue(null);

      await expect(service.getLinkedAccounts('user-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should list email, google and apple providers when all present', async () => {
      authRepository.findUserLinkedAccountInfo.mockResolvedValue({
        email: 'test@example.com',
        googleId: 'g-1',
        appleId: 'a-1',
        hasLocalPassword: true,
      });

      const result = await service.getLinkedAccounts('user-1');

      expect(result).toEqual({
        success: true,
        message: 'Linked accounts retrieved',
        statusCode: 200,
        data: [
          { provider: 'email', email: 'test@example.com', linkedAt: null },
          { provider: 'google', email: 'test@example.com', linkedAt: null },
          { provider: 'apple', email: 'test@example.com', linkedAt: null },
        ],
      });
    });

    it('should omit email provider when user has no local password', async () => {
      authRepository.findUserLinkedAccountInfo.mockResolvedValue({
        email: 'test@example.com',
        googleId: 'g-1',
        appleId: null,
        hasLocalPassword: false,
      });

      const result = await service.getLinkedAccounts('user-1');

      expect(result.data).toEqual([
        { provider: 'google', email: 'test@example.com', linkedAt: null },
      ]);
    });
  });

  describe('unlinkProvider', () => {
    it('should reject an invalid provider', async () => {
      await expect(
        service.unlinkProvider('user-1', 'facebook'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw NotFoundException when user not found in transaction', async () => {
      authRepository.transaction.mockImplementation((fn) =>
        fn({
          findActiveUserLinkedProviderFields: jest.fn().mockResolvedValue(null),
          unlinkProviderField: jest.fn(),
        }),
      );

      await expect(service.unlinkProvider('user-1', 'google')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should reject unlinking a provider that is not linked', async () => {
      authRepository.transaction.mockImplementation((fn) =>
        fn({
          findActiveUserLinkedProviderFields: jest.fn().mockResolvedValue({
            googleId: null,
            appleId: 'a-1',
            hasLocalPassword: true,
          }),
          unlinkProviderField: jest.fn(),
        }),
      );

      await expect(service.unlinkProvider('user-1', 'google')).rejects.toThrow(
        'google account is not linked.',
      );
    });

    it('should reject unlinking the last remaining sign-in method', async () => {
      authRepository.transaction.mockImplementation((fn) =>
        fn({
          findActiveUserLinkedProviderFields: jest.fn().mockResolvedValue({
            googleId: 'g-1',
            appleId: null,
            hasLocalPassword: false,
          }),
          unlinkProviderField: jest.fn(),
        }),
      );

      await expect(service.unlinkProvider('user-1', 'google')).rejects.toThrow(
        'Cannot unlink. You must have at least one linked sign-in method.',
      );
    });

    it('should unlink a provider when another sign-in method remains', async () => {
      const unlinkProviderField = jest.fn().mockResolvedValue(undefined);
      authRepository.transaction.mockImplementation((fn) =>
        fn({
          findActiveUserLinkedProviderFields: jest.fn().mockResolvedValue({
            googleId: 'g-1',
            appleId: null,
            hasLocalPassword: true,
          }),
          unlinkProviderField,
        }),
      );

      const result = await service.unlinkProvider('user-1', 'google');

      expect(unlinkProviderField).toHaveBeenCalledWith('user-1', 'googleId');
      expect(result).toEqual({
        success: true,
        message: 'google account unlinked successfully',
        statusCode: 200,
        data: null,
      });
    });
  });

  describe('linkApple', () => {
    it('links the subject under the caller session', async () => {
      (appleSigninAuth.verifyIdToken as jest.Mock).mockResolvedValue({
        sub: 'apple-1',
      });
      authRepository.linkAppleAccountIfUnset.mockResolvedValue({ count: 1 });

      await service.linkApple('user-1', 'session-1', 'id-token');

      expect(authRepository.linkAppleAccountIfUnset).toHaveBeenCalledWith(
        'user-1',
        'apple-1',
        { sessionId: 'session-1' },
      );
    });

    it('answers 401 when the caller session was revoked before the link wrote', async () => {
      (appleSigninAuth.verifyIdToken as jest.Mock).mockResolvedValue({
        sub: 'apple-1',
      });
      authRepository.linkAppleAccountIfUnset.mockRejectedValue(
        new ProviderLinkSessionRevokedError(),
      );

      await expect(
        service.linkApple('user-1', 'session-1', 'id-token'),
      ).rejects.toEqual(new UnauthorizedException('Session has been revoked'));
    });
  });

  describe('linkGoogle', () => {
    it('answers 401 when the caller session was revoked before the link wrote', async () => {
      authRepository.linkGoogleAccountIfUnset.mockRejectedValue(
        new ProviderLinkSessionRevokedError(),
      );

      await expect(
        service.linkGoogle('user-1', 'session-1', 'id-token'),
      ).rejects.toEqual(new UnauthorizedException('Session has been revoked'));
      expect(authRepository.linkGoogleAccountIfUnset).toHaveBeenCalledWith(
        'user-1',
        'google-1',
        { sessionId: 'session-1' },
      );
    });
  });
});
