import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as crypto from 'crypto';
import { SessionRevokedError } from '@/prisma/live-session';
import { AppEvents, UserEmailVerifiedEvent } from '@/shared/events';
import { TokenType, UserDto, VerifyEmailV2ResponseDto } from '../dto/auth.dto';
import { AUTH_REPOSITORY, IAuthRepository } from '../repositories';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';

export const VERIFY_FIRST_INVALID_MESSAGE = 'Invalid or expired code';
export const VERIFY_FIRST_MAX_ATTEMPTS = 5;

@Injectable()
export class VerifyFirstService {
  constructor(
    @Inject(AUTH_REPOSITORY)
    private readonly authRepository: IAuthRepository,
    private readonly tokenService: TokenService,
    private readonly passwordService: PasswordService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async verifyEmail(
    email: string,
    code: string,
    password?: string,
  ): Promise<VerifyEmailV2ResponseDto> {
    const user = await this.authRepository.findUserByEmailIgnoringCase(email);
    if (!user || user.isEmailVerified || user.isSuspended || user.isDeleted) {
      throw this.invalid();
    }

    const [stored] = (
      await this.authRepository.findTokensByUserEmail(
        email,
        TokenType.VERIFICATION,
      )
    ).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (!stored) throw this.invalid();

    const admitted = await this.authRepository.reserveTokenAttempt(
      stored.id,
      new Date(),
      VERIFY_FIRST_MAX_ATTEMPTS,
    );
    if (!admitted || !this.matches(code, stored.token)) throw this.invalid();

    const verified = await this.authRepository.verifyRegistration({
      userId: user.id,
      email,
      tokenId: stored.id,
      replacementPasswordHash: await this.passwordService.hashPassword(
        crypto.randomBytes(16).toString('hex'),
      ),
      provenPasswordHash: (await this.registrantProvedPassword(user, password))
        ? user.passwordHash
        : null,
    });
    if (!verified) throw this.invalid();

    this.eventEmitter.emit(AppEvents.USER_EMAIL_VERIFIED, {
      userId: user.id,
      email: user.email,
      verifiedAt: new Date(),
    } satisfies UserEmailVerifiedEvent);

    const current = await this.authRepository.findUserByIdWithProfile(user.id);
    if (!current) throw this.invalid();
    const numberOfKids = await this.authRepository.countKidsByParentId(user.id);
    const userDto = new UserDto({ ...current, numberOfKids });
    const tokens = await this.tokenService
      .createTokenPairForVerifiedEmail(userDto, email)
      .catch((error: unknown) => {
        if (error instanceof SessionRevokedError) throw this.invalid();
        throw error;
      });
    return {
      message: 'Email verified successfully',
      user: userDto,
      jwt: tokens.jwt,
      refreshToken: tokens.refreshToken,
    };
  }

  private async registrantProvedPassword(
    user: { verifyFirstRegisteredAt: Date | null; passwordHash: string },
    password: string | undefined,
  ): Promise<boolean> {
    if (user.verifyFirstRegisteredAt === null || password === undefined) {
      return false;
    }
    return this.passwordService.verifyPassword(password, user.passwordHash);
  }

  private matches(code: string, storedHash: string): boolean {
    const given = Buffer.from(this.tokenService.hashToken(code));
    const expected = Buffer.from(storedHash);
    return (
      given.length === expected.length &&
      crypto.timingSafeEqual(given, expected)
    );
  }

  private invalid(): BadRequestException {
    return new BadRequestException(VERIFY_FIRST_INVALID_MESSAGE);
  }
}
