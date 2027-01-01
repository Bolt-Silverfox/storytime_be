import { BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as crypto from 'crypto';
import { TokenType } from '../dto/auth.dto';
import type { IAuthRepository } from '../repositories';
import { SessionRevokedError } from '@/prisma/live-session';
import { AppEvents } from '@/shared/events';
import {
  VERIFY_FIRST_INVALID_MESSAGE,
  VERIFY_FIRST_MAX_ATTEMPTS,
  VerifyFirstService,
} from './verify-first.service';

const EMAIL = 'owner@example.com';
const CODE = '123456';
const PASSWORD = 'Sup3rSecret#pw';
const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

const account = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-1',
  email: EMAIL,
  name: 'Owner',
  role: 'parent',
  isEmailVerified: false,
  isSuspended: false,
  isDeleted: false,
  passwordHash: 'registrant-hash',
  verifyFirstRegisteredAt: new Date(),
  ...overrides,
});

const build = () => {
  const repo = {
    findUserByEmailIgnoringCase: jest.fn().mockResolvedValue(account()),
    findTokensByUserEmail: jest.fn().mockResolvedValue([
      {
        id: 'token-1',
        token: sha256(CODE),
        type: TokenType.VERIFICATION,
        createdAt: new Date(),
      },
    ]),
    reserveTokenAttempt: jest.fn().mockResolvedValue(true),
    verifyRegistration: jest.fn().mockResolvedValue(true),
    findUserByIdWithProfile: jest
      .fn()
      .mockResolvedValue(account({ isEmailVerified: true })),
    countKidsByParentId: jest.fn().mockResolvedValue(0),
  };
  const tokenService = {
    hashToken: jest.fn(sha256),
    createTokenPairForVerifiedEmail: jest
      .fn()
      .mockResolvedValue({ jwt: 'jwt', refreshToken: 'refresh' }),
  };
  const passwordService = {
    hashPassword: jest.fn().mockResolvedValue('random-hash'),
    verifyPassword: jest.fn((plain: string, hash: string) =>
      Promise.resolve(plain === PASSWORD && hash === 'registrant-hash'),
    ),
  };
  const events = new EventEmitter2();
  const emitted = jest.spyOn(events, 'emit');
  const service = new VerifyFirstService(
    repo as unknown as IAuthRepository,
    tokenService as never,
    passwordService as never,
    events,
  );
  return { repo, tokenService, passwordService, emitted, service };
};

const expectGeneric = async (outcome: Promise<unknown>) => {
  const error = await outcome.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BadRequestException);
  expect((error as BadRequestException).getResponse()).toEqual({
    message: VERIFY_FIRST_INVALID_MESSAGE,
    error: 'Bad Request',
    statusCode: 400,
  });
};

describe('VerifyFirstService.verifyEmail', () => {
  it('verifies a v2 account, keeps the password its verifier proved and opens exactly one session bound to the email', async () => {
    const { repo, tokenService, emitted, service } = build();

    const result = await service.verifyEmail(EMAIL, CODE, PASSWORD);

    expect(repo.reserveTokenAttempt).toHaveBeenCalledWith(
      'token-1',
      expect.any(Date),
      VERIFY_FIRST_MAX_ATTEMPTS,
    );
    expect(repo.verifyRegistration).toHaveBeenCalledWith({
      userId: 'user-1',
      email: EMAIL,
      tokenId: 'token-1',
      replacementPasswordHash: 'random-hash',
      provenPasswordHash: 'registrant-hash',
    });
    expect(tokenService.createTokenPairForVerifiedEmail).toHaveBeenCalledTimes(
      1,
    );
    expect(tokenService.createTokenPairForVerifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      EMAIL,
    );
    expect(result).toMatchObject({
      message: 'Email verified successfully',
      user: { id: 'user-1' },
      jwt: 'jwt',
      refreshToken: 'refresh',
    });
    expect(emitted).toHaveBeenCalledWith(
      AppEvents.USER_EMAIL_VERIFIED,
      expect.objectContaining({ userId: 'user-1' }),
    );
  });

  it.each([
    ['no password is given', account(), undefined],
    ['the password is wrong', account(), 'not-the-password'],
    [
      'the account was not registered through v2',
      account({ verifyFirstRegisteredAt: null }),
      PASSWORD,
    ],
  ])('replaces the password when %s', async (_label, user, password) => {
    const { repo, service } = build();
    repo.findUserByEmailIgnoringCase.mockResolvedValue(user);

    await service.verifyEmail(EMAIL, CODE, password);

    expect(repo.verifyRegistration).toHaveBeenCalledWith(
      expect.objectContaining({
        replacementPasswordHash: 'random-hash',
        provenPasswordHash: null,
      }),
    );
  });

  it.each([
    ['an unknown email', { user: null }],
    ['a verified account', { user: account({ isEmailVerified: true }) }],
    ['a suspended account', { user: account({ isSuspended: true }) }],
    ['a deleted account', { user: account({ isDeleted: true }) }],
  ])(
    'answers the generic error for %s without counting an attempt',
    async (_label, { user }) => {
      const { repo, service } = build();
      repo.findUserByEmailIgnoringCase.mockResolvedValue(user);

      await expectGeneric(service.verifyEmail(EMAIL, CODE));
      expect(repo.reserveTokenAttempt).not.toHaveBeenCalled();
      expect(repo.verifyRegistration).not.toHaveBeenCalled();
    },
  );

  it('answers the generic error when the account has no code', async () => {
    const { repo, service } = build();
    repo.findTokensByUserEmail.mockResolvedValue([]);

    await expectGeneric(service.verifyEmail(EMAIL, CODE));
    expect(repo.verifyRegistration).not.toHaveBeenCalled();
  });

  it('checks the newest code when several exist', async () => {
    const { repo, service } = build();
    repo.findTokensByUserEmail.mockResolvedValue([
      { id: 'old', token: sha256(CODE), createdAt: new Date(1_000) },
      { id: 'new', token: sha256('654321'), createdAt: new Date(2_000) },
    ]);

    await expectGeneric(service.verifyEmail(EMAIL, CODE));
    expect(repo.reserveTokenAttempt).toHaveBeenCalledWith(
      'new',
      expect.any(Date),
      VERIFY_FIRST_MAX_ATTEMPTS,
    );
  });

  it('counts a wrong code and does not verify', async () => {
    const { repo, service } = build();

    await expectGeneric(service.verifyEmail(EMAIL, '000000'));
    expect(repo.reserveTokenAttempt).toHaveBeenCalledTimes(1);
    expect(repo.verifyRegistration).not.toHaveBeenCalled();
  });

  it('refuses the right code once the attempts are spent or the code expired', async () => {
    const { repo, service } = build();
    repo.reserveTokenAttempt.mockResolvedValue(false);

    await expectGeneric(service.verifyEmail(EMAIL, CODE));
    expect(repo.verifyRegistration).not.toHaveBeenCalled();
  });

  it('refuses when another request used the code first', async () => {
    const { repo, tokenService, service } = build();
    repo.verifyRegistration.mockResolvedValue(false);

    await expectGeneric(service.verifyEmail(EMAIL, CODE));
    expect(tokenService.createTokenPairForVerifiedEmail).not.toHaveBeenCalled();
  });

  it('answers the generic error when the account stopped qualifying before the session', async () => {
    const { tokenService, service } = build();
    tokenService.createTokenPairForVerifiedEmail.mockRejectedValue(
      new SessionRevokedError(),
    );

    await expectGeneric(service.verifyEmail(EMAIL, CODE));
  });
});
