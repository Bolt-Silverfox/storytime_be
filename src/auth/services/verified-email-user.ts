import * as crypto from 'crypto';
import { Prisma, Role } from '@prisma/client';
import {
  EmailAlreadyRegisteredError,
  holdsEmail,
} from '@/prisma/email-identity';
import type {
  IAuthRepository,
  UserWithProfileAndAvatar,
} from '../repositories';
import { InactiveAccountError } from '../repositories/inactive-account.error';
import { TakeoverTargetChangedError } from '../repositories/takeover-target-changed.error';
import type { PasswordService } from './password.service';

export interface VerifiedEmailDeps {
  authRepository: IAuthRepository;
  passwordService: Pick<PasswordService, 'hashPassword'>;
}

export interface VerifiedEmailInput {
  email: string;
  beforeCreate?: () => Promise<void>;
}

export interface VerifiedEmailResult {
  user: UserWithProfileAndAvatar;
  isNewUser: boolean;
  newlyVerified: boolean;
}

const isEmailConflict = (error: unknown): boolean => {
  if (error instanceof EmailAlreadyRegisteredError) return true;
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  ) {
    return false;
  }
  const target = error.meta?.target;
  return Array.isArray(target)
    ? target.includes('email')
    : typeof target === 'string' && target.includes('email');
};

export function signInByVerifiedEmail(
  deps: VerifiedEmailDeps,
  input: VerifiedEmailInput,
): Promise<VerifiedEmailResult> {
  return resolveAccount(deps, input, true);
}

async function resolveAccount(
  deps: VerifiedEmailDeps,
  input: VerifiedEmailInput,
  canRetry: boolean,
): Promise<VerifiedEmailResult> {
  const { authRepository } = deps;
  const { email } = input;
  let creationCharged = false;
  const retryOr = (error: Error) => {
    if (canRetry) {
      const beforeCreate = creationCharged ? undefined : input.beforeCreate;
      return resolveAccount(deps, { ...input, beforeCreate }, false);
    }
    throw error;
  };

  const existing = await authRepository.findUserByEmailIgnoringCase(email);
  if (!existing) {
    await input.beforeCreate?.();
    creationCharged = true;
    try {
      const user = await authRepository.createUser({
        name: email,
        email,
        passwordHash: await randomPasswordHash(deps),
        hasLocalPassword: false,
        isEmailVerified: true,
        role: Role.parent,
        onboardingStatus: 'email_verified',
        profile: { create: { country: 'NG' } },
      });
      return { user, isNewUser: true, newlyVerified: false };
    } catch (error) {
      if (isEmailConflict(error)) {
        return retryOr(error as Error);
      }
      throw error;
    }
  }

  if (existing.isSuspended || existing.isDeleted) {
    throw new InactiveAccountError();
  }

  let newlyVerified = false;
  if (!existing.isEmailVerified) {
    const claim = await authRepository.claimUnverifiedAccount(
      existing.id,
      email,
      await randomPasswordHash(deps),
    );
    if (claim === 'email-moved') {
      return retryOr(new TakeoverTargetChangedError());
    }
    newlyVerified = claim === 'claimed';
  }

  const user = await authRepository.findUserByIdWithProfile(existing.id);
  if (!user || !holdsEmail(user.email, email)) {
    return retryOr(new TakeoverTargetChangedError());
  }
  return { user, isNewUser: false, newlyVerified };
}

function randomPasswordHash({ passwordService }: VerifiedEmailDeps) {
  return passwordService.hashPassword(crypto.randomBytes(16).toString('hex'));
}
