import { Prisma } from '@prisma/client';
import { EmailAlreadyRegisteredError } from '@/prisma/email-identity';
import type { IAuthRepository } from '../repositories';
import { InactiveAccountError } from '../repositories/inactive-account.error';
import { TakeoverTargetChangedError } from '../repositories/takeover-target-changed.error';
import { signInByVerifiedEmail } from './verified-email-user';

const EMAIL = 'owner@example.com';

const account = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-1',
  email: EMAIL,
  isEmailVerified: true,
  isSuspended: false,
  isDeleted: false,
  passwordHash: 'stored-hash',
  profile: null,
  avatar: null,
  ...overrides,
});

const emailTaken = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: ['email'] },
  });

const build = () => {
  const repo = {
    findUserByEmailIgnoringCase: jest.fn().mockResolvedValue(null),
    findUserByIdWithProfile: jest.fn(),
    claimUnverifiedAccount: jest.fn().mockResolvedValue('claimed'),
    createUser: jest.fn(),
  };
  const passwordService = {
    hashPassword: jest.fn().mockResolvedValue('random-hash'),
  };
  const beforeCreate = jest.fn().mockResolvedValue(undefined);
  const run = () =>
    signInByVerifiedEmail(
      {
        authRepository: repo as unknown as IAuthRepository,
        passwordService,
      },
      { email: EMAIL, beforeCreate },
    );
  return { repo, passwordService, beforeCreate, run };
};

describe('signInByVerifiedEmail', () => {
  it('creates a verified parent with no local password when no account holds the email', async () => {
    const { repo, beforeCreate, run } = build();
    repo.createUser.mockResolvedValue(account({ id: 'new-user' }));

    const result = await run();

    expect(beforeCreate).toHaveBeenCalledTimes(1);
    expect(repo.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        email: EMAIL,
        passwordHash: 'random-hash',
        hasLocalPassword: false,
        isEmailVerified: true,
        role: 'parent',
        onboardingStatus: 'email_verified',
        profile: { create: { country: 'NG' } },
      }),
    );
    expect(result).toMatchObject({
      user: { id: 'new-user' },
      isNewUser: true,
      newlyVerified: false,
    });
  });

  it('signs into a verified account without touching it', async () => {
    const { repo, beforeCreate, run } = build();
    repo.findUserByEmailIgnoringCase.mockResolvedValue(account());
    repo.findUserByIdWithProfile.mockResolvedValue(account());

    const result = await run();

    expect(repo.claimUnverifiedAccount).not.toHaveBeenCalled();
    expect(repo.createUser).not.toHaveBeenCalled();
    expect(beforeCreate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isNewUser: false, newlyVerified: false });
  });

  it('claims an unverified account with a fresh random password', async () => {
    const { repo, run } = build();
    repo.findUserByEmailIgnoringCase.mockResolvedValue(
      account({ isEmailVerified: false }),
    );
    repo.findUserByIdWithProfile.mockResolvedValue(account());

    const result = await run();

    expect(repo.claimUnverifiedAccount).toHaveBeenCalledWith(
      'user-1',
      EMAIL,
      'random-hash',
    );
    expect(result).toMatchObject({ isNewUser: false, newlyVerified: true });
  });

  it('reports no new verification when the account was verified before the claim ran', async () => {
    const { repo, run } = build();
    repo.findUserByEmailIgnoringCase.mockResolvedValue(
      account({ isEmailVerified: false }),
    );
    repo.claimUnverifiedAccount.mockResolvedValue('already-verified');
    repo.findUserByIdWithProfile.mockResolvedValue(account());

    await expect(run()).resolves.toMatchObject({ newlyVerified: false });
  });

  it.each([
    ['suspended', { isSuspended: true }],
    ['deleted', { isDeleted: true }],
  ])('refuses a %s account before changing anything', async (_label, flags) => {
    const { repo, run } = build();
    repo.findUserByEmailIgnoringCase.mockResolvedValue(
      account({ isEmailVerified: false, ...flags }),
    );

    await expect(run()).rejects.toBeInstanceOf(InactiveAccountError);
    expect(repo.claimUnverifiedAccount).not.toHaveBeenCalled();
  });

  it('looks the email up again when the matched account moved to another email before the claim', async () => {
    const { repo, beforeCreate, run } = build();
    repo.findUserByEmailIgnoringCase
      .mockResolvedValueOnce(account({ isEmailVerified: false }))
      .mockResolvedValueOnce(null);
    repo.claimUnverifiedAccount.mockResolvedValue('email-moved');
    repo.createUser.mockResolvedValue(account({ id: 'fresh' }));

    const result = await run();

    expect(result).toMatchObject({ user: { id: 'fresh' }, isNewUser: true });
    expect(beforeCreate).toHaveBeenCalledTimes(1);
  });

  it('gives up when the matched account keeps moving away', async () => {
    const { repo, run } = build();
    repo.findUserByEmailIgnoringCase.mockResolvedValue(
      account({ isEmailVerified: false }),
    );
    repo.claimUnverifiedAccount.mockResolvedValue('email-moved');
    repo.findUserByIdWithProfile.mockResolvedValue(
      account({ isEmailVerified: false }),
    );

    await expect(run()).rejects.toBeInstanceOf(TakeoverTargetChangedError);
    expect(repo.claimUnverifiedAccount).toHaveBeenCalledTimes(2);
  });

  it('refuses an account that no longer holds the email when it is reloaded', async () => {
    const { repo, run } = build();
    repo.findUserByEmailIgnoringCase.mockResolvedValue(account());
    repo.findUserByIdWithProfile.mockResolvedValue(
      account({ email: 'elsewhere@example.com' }),
    );

    await expect(run()).rejects.toBeInstanceOf(TakeoverTargetChangedError);
  });

  it.each([
    ['a case-variant twin', () => new EmailAlreadyRegisteredError()],
    ['an exact duplicate', emailTaken],
  ])(
    'signs into the account that %s created first, charging creation once',
    async (_label, conflict) => {
      const { repo, beforeCreate, run } = build();
      repo.findUserByEmailIgnoringCase
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(account({ id: 'winner' }));
      repo.createUser.mockRejectedValue(conflict());
      repo.findUserByIdWithProfile.mockResolvedValue(account({ id: 'winner' }));

      const result = await run();

      expect(beforeCreate).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        user: { id: 'winner' },
        isNewUser: false,
      });
    },
  );

  it('rethrows a create failure that is not an email conflict', async () => {
    const { repo, run } = build();
    const failure = new Error('database down');
    repo.createUser.mockRejectedValue(failure);

    await expect(run()).rejects.toBe(failure);
  });
});
