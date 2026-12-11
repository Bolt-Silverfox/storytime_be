import {
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
  Inject,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { RedisService } from '@/redis/redis.service';
import { TokenService } from './token.service';
import {
  AccountAttemptBudget,
  AttemptCharge,
  IssuanceAdmission,
  IssuanceBudget,
  ResetAttemptCounter,
} from './reset-attempt-counter';
import {
  ResetRedisConnection,
  resetRedisOptions,
} from './reset-redis-connection';
import { isTokenExpired } from './token-expiry';
import { RESET_CODE_DIGITS, ResetCodeVersion } from './reset-code-digest';
import { generateResetCode } from '@/shared/utils/generate-token';
import {
  TokenType,
  RequestResetDto,
  ValidateResetTokenDto,
  ResetPasswordDto,
  ChangePasswordDto,
} from '../dto/auth.dto';
import * as bcrypt from 'bcryptjs';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AppEvents, UserPasswordChangedEvent } from '@/shared/events';
import {
  AUTH_REPOSITORY,
  IAuthRepository,
  TokenOwnerEmailChangedError,
} from '../repositories';

const RESET_MAX_FAILED_ATTEMPTS = 5;
const RESET_MAX_ISSUANCES = 5;
const RESET_MAX_ACCOUNT_ATTEMPTS = 10;
const RESET_ACCOUNT_WINDOW_MS = 24 * 60 * 60 * 1000;
const RESET_ATTEMPT_LEASE_MS = 60 * 1000;
const RESET_COUNTER_WINDOW_MS = 60 * 60 * 1000;
const RESET_CODE_LIFETIME_HOURS = 24;
const RESET_CODE_LIFETIME_MS = RESET_CODE_LIFETIME_HOURS * 60 * 60 * 1000;
const RESET_CODE_MAX_COLLISION_RETRIES = 5;
const RESET_REDIS_TIMEOUT_MS = 2000;
export const RESET_REDIS_MAX_IN_FLIGHT = 32;
export const RESET_REDIS_TRIP_AFTER_TIMEOUTS = 3;
export const RESET_REDIS_COOLDOWN_MS = 1000;
export const RESET_UNOWNED_MISS_KEY = 'password-reset:unowned-misses';

const normalizeEmail = (email: string) => email.toLowerCase().trim();
const emailDigest = (email: string) =>
  createHash('sha256').update(normalizeEmail(email)).digest('hex');
const ownedBy = (token: { user: { email: string } }, email: string) =>
  normalizeEmail(token.user.email) === normalizeEmail(email);

@Injectable()
export class PasswordService implements OnModuleDestroy {
  private readonly logger = new Logger(PasswordService.name);
  private readonly resetRedis: ResetRedisConnection;
  private readonly tokenFailures: ResetAttemptCounter;
  private readonly issuances: IssuanceBudget;
  private readonly accountAttempts: AccountAttemptBudget;

  constructor(
    @Inject(AUTH_REPOSITORY)
    private readonly authRepository: IAuthRepository,
    private readonly eventEmitter: EventEmitter2,
    private readonly tokenService: TokenService,
    private readonly redis: RedisService,
  ) {
    this.resetRedis = new ResetRedisConnection(
      () =>
        redis.client.duplicate(
          resetRedisOptions(
            RESET_REDIS_TIMEOUT_MS,
            redis.client.options?.connectionName,
          ),
        ),
      {
        timeoutMs: RESET_REDIS_TIMEOUT_MS,
        maxInFlight: RESET_REDIS_MAX_IN_FLIGHT,
        tripAfterTimeouts: RESET_REDIS_TRIP_AFTER_TIMEOUTS,
        cooldownMs: RESET_REDIS_COOLDOWN_MS,
      },
    );
    this.tokenFailures = new ResetAttemptCounter(
      this.resetRedis,
      RESET_CODE_LIFETIME_MS,
    );
    this.accountAttempts = new AccountAttemptBudget(
      this.resetRedis,
      RESET_ACCOUNT_WINDOW_MS,
      RESET_ATTEMPT_LEASE_MS,
      RESET_MAX_ACCOUNT_ATTEMPTS,
    );
    this.issuances = new IssuanceBudget(
      this.resetRedis,
      RESET_COUNTER_WINDOW_MS,
      RESET_MAX_ISSUANCES,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.resetRedis.close();
  }

  private tokenFailuresKey(tokenId: string): string {
    return `password-reset:token-failures:${tokenId}`;
  }

  private issuanceKey(email: string): string {
    return `password-reset:issued:${emailDigest(email)}`;
  }

  private accountAttemptsKey(email: string): string {
    return `password-reset:account-misses:${emailDigest(email)}`;
  }

  private async chargeAccountAttempt(email: string): Promise<string> {
    let charge: AttemptCharge;
    try {
      charge = await this.accountAttempts.charge(
        this.accountAttemptsKey(email),
      );
    } catch (error) {
      throw this.unavailable('Failed to count reset attempt', error);
    }
    if (!charge.admitted) {
      throw new NotFoundException('Invalid reset token');
    }
    return charge.attempt;
  }

  private async settleAttempt<T>(
    email: string,
    attempt: string,
    check: () => Promise<T>,
  ): Promise<T> {
    try {
      return await check();
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof UnauthorizedException
      ) {
        let live: boolean;
        try {
          live = await this.accountAttempts.confirmMiss(
            this.accountAttemptsKey(email),
            attempt,
          );
        } catch (confirmError) {
          throw this.unavailable('Failed to count reset attempt', confirmError);
        }
        if (!live) throw this.lapsed();
      }
      throw error;
    }
  }

  private async releaseAccountAttempt(email: string, attempt: string) {
    let live: boolean;
    try {
      live = await this.accountAttempts.release(
        this.accountAttemptsKey(email),
        attempt,
      );
    } catch (error) {
      throw this.unavailable('Failed to release reset attempt', error);
    }
    if (!live) throw this.lapsed();
  }

  private async ensureAttemptLive(email: string, attempt: string) {
    let live: boolean;
    try {
      live = await this.accountAttempts.isLive(
        this.accountAttemptsKey(email),
        attempt,
      );
    } catch (error) {
      throw this.unavailable('Failed to check reset attempt', error);
    }
    if (!live) throw this.lapsed();
  }

  private lapsed(): ServiceUnavailableException {
    this.logger.warn('Reset attempt outlasted its lease');
    return new ServiceUnavailableException(
      'Password reset is temporarily unavailable. Try again later.',
    );
  }

  private async clearAccountAttempts(email: string) {
    try {
      await this.accountAttempts.clear(this.accountAttemptsKey(email));
    } catch (error) {
      this.logFailure('Failed to clear reset attempts', error);
    }
  }

  private unavailable(
    context: string,
    error: unknown,
  ): ServiceUnavailableException {
    this.logFailure(context, error);
    return new ServiceUnavailableException(
      'Password reset is temporarily unavailable. Try again later.',
    );
  }

  private async clearTokenFailures(tokenId: string) {
    try {
      await this.tokenFailures.clear(this.tokenFailuresKey(tokenId));
    } catch (error) {
      this.logFailure('Failed to clear reset attempts', error);
    }
  }

  private logFailure(context: string, error: unknown) {
    const code = (error as { code?: unknown } | null)?.code;
    const kind =
      typeof code === 'string'
        ? code
        : error instanceof Error
          ? error.name
          : typeof error;
    this.logger.error(`${context} (${kind})`);
  }

  private async chargeForeignToken(tokenId: string) {
    let failures: number;
    try {
      failures = await this.tokenFailures.chargeMiss(
        this.tokenFailuresKey(tokenId),
      );
    } catch (error) {
      await this.deleteQuietly(tokenId, 'Failed to burn reset code');
      throw error;
    }
    if (failures >= RESET_MAX_FAILED_ATTEMPTS) {
      await this.authRepository.deleteToken(tokenId);
    }
  }

  private async chargeOwnedTokens(email: string) {
    const ownedTokens = (
      await this.authRepository.findTokensByUserEmail(
        email,
        TokenType.PASSWORD_RESET,
      )
    ).filter((owned) => !isTokenExpired(owned));
    const chargedKeys =
      ownedTokens.length > 0
        ? ownedTokens.map((owned) => this.tokenFailuresKey(owned.id))
        : [RESET_UNOWNED_MISS_KEY];
    const charges = await Promise.allSettled(
      chargedKeys.map((key) => this.tokenFailures.chargeMiss(key)),
    );
    for (const [i, owned] of ownedTokens.entries()) {
      const charge = charges[i];
      if (
        charge.status === 'fulfilled' &&
        charge.value >= RESET_MAX_FAILED_ATTEMPTS
      ) {
        await this.deleteQuietly(owned.id, 'Failed to burn reset code');
      }
    }
    const failed = charges.find((charge) => charge.status === 'rejected');
    if (failed) {
      throw this.unavailable('Failed to count reset attempt', failed.reason);
    }
  }

  private async deleteQuietly(tokenId: string, context: string) {
    try {
      await this.authRepository.deleteToken(tokenId);
    } catch (error) {
      this.logFailure(context, error);
    }
  }

  private async failuresOf(tokenId: string) {
    try {
      return await this.tokenFailures.misses(this.tokenFailuresKey(tokenId));
    } catch (error) {
      throw this.unavailable('Failed to read reset attempts', error);
    }
  }

  private async findResetCode(
    token: string,
    email: string,
    version: ResetCodeVersion,
  ) {
    const keyed = await this.authRepository.findTokenByHashedToken(
      this.tokenService.hashResetCode(token, version),
      TokenType.PASSWORD_RESET,
    );
    if (version !== 'v1' || (keyed && ownedBy(keyed, email))) return keyed;
    const legacy = await this.authRepository.findTokenByHashedToken(
      this.tokenService.hashToken(token),
      TokenType.PASSWORD_RESET,
    );
    return legacy && ownedBy(legacy, email) ? legacy : (keyed ?? legacy);
  }

  private async findOwnedLiveCode(
    token: string,
    email: string,
    version: ResetCodeVersion,
  ) {
    const resetToken = await this.findResetCode(token, email, version);
    const ownsResetToken = resetToken && ownedBy(resetToken, email);

    if (ownsResetToken) {
      const failures = isTokenExpired(resetToken)
        ? 0
        : await this.failuresOf(resetToken.id);
      if (isTokenExpired(resetToken)) {
        return this.rejectExpired(resetToken.id, email);
      }
      if (failures < RESET_MAX_FAILED_ATTEMPTS) {
        return resetToken;
      }
      await this.deleteQuietly(resetToken.id, 'Failed to burn reset code');
      throw new NotFoundException('Invalid reset token');
    }

    try {
      await this.chargeOwnedTokens(email);
    } finally {
      if (resetToken && !ownsResetToken && !isTokenExpired(resetToken)) {
        this.chargeForeignToken(resetToken.id).catch((error: unknown) =>
          this.logFailure('Failed to charge reset token owner', error),
        );
      }
    }
    throw new NotFoundException('Invalid reset token');
  }

  private async rejectExpired(tokenId: string, email: string): Promise<never> {
    await this.chargeOwnedTokens(email);
    await this.deleteQuietly(tokenId, 'Failed to delete expired reset code');
    throw new UnauthorizedException('Reset token has expired');
  }

  private async releaseIssuance(
    email: string,
    admission: IssuanceAdmission,
  ): Promise<void> {
    try {
      await this.issuances.release(this.issuanceKey(email), admission.window);
    } catch (error) {
      this.logFailure('Failed to release reset issuance', error);
    }
  }

  private async issueResetCode(
    userId: string,
    deliveryEmail: string,
    version: ResetCodeVersion,
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const { token, expiresAt } = generateResetCode(
        RESET_CODE_LIFETIME_HOURS,
        RESET_CODE_DIGITS[version],
      );
      const id = randomUUID();
      try {
        await this.authRepository.replaceUserToken({
          id,
          userId,
          token: this.tokenService.hashResetCode(token, version),
          expiresAt,
          type: TokenType.PASSWORD_RESET,
          expectedEmail: deliveryEmail,
        });
        return token;
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
          if (await this.storedCodeOwnedBy(id, userId, error)) return token;
          throw error;
        }
        if (
          error.code !== 'P2002' ||
          attempt >= RESET_CODE_MAX_COLLISION_RETRIES
        ) {
          throw error;
        }
      }
    }
  }

  private async storedCodeOwnedBy(
    id: string,
    userId: string,
    storeError: unknown,
  ): Promise<boolean> {
    let stored: Awaited<ReturnType<IAuthRepository['findTokenById']>>;
    try {
      stored = await this.authRepository.findTokenById(id);
    } catch {
      throw storeError;
    }
    return stored?.userId === userId;
  }

  /**
   * Request a password reset - sends reset email to user
   */

  async requestPasswordReset(
    data: RequestResetDto,
    ip?: string,
    userAgent?: string,
    version: ResetCodeVersion = 'v2',
  ): Promise<{ message: string }> {
    const { email } = data;
    let admission: IssuanceAdmission;
    try {
      admission = await this.issuances.admit(this.issuanceKey(email));
    } catch (error) {
      throw this.unavailable('Failed to count reset attempt', error);
    }
    if (!admission.admitted) {
      return { message: 'Password reset token sent' };
    }

    let user: Awaited<
      ReturnType<IAuthRepository['findUserByEmailIgnoringCase']>
    >;
    try {
      user = await this.authRepository.findUserByEmailIgnoringCase(email);
    } catch (error) {
      await this.releaseIssuance(email, admission);
      throw error;
    }
    if (!user) {
      return { message: 'Password reset token sent' };
    }

    // Security: alert the user when a reset is requested from an unfamiliar IP.
    // We deliberately DO NOT record the IP here — an unauthenticated reset
    // request must not be able to establish a "known" IP (that would let an
    // attacker silence future alerts for their own address). Known IPs are
    // only ever recorded after a successful, token-authenticated reset (see
    // resetPassword). Best-effort — never block the reset if this fails.
    if (ip) {
      try {
        const knownIp = await this.authRepository.findKnownUserIP(user.id, ip);
        if (!knownIp) {
          this.eventEmitter.emit('password.reset_alert', {
            userId: user.id,
            email: user.email,
            ipAddress: ip,
            userAgent: userAgent || 'Unknown Device',
            timestamp: new Date().toISOString(),
            userName: user.name || user.email.split('@')[0],
          });
        } else {
          await this.authRepository.touchUserIP(knownIp.id);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`IP check/alert failed: ${message}`);
        // Continue with the password reset — security alerting must not block it.
      }
    }

    let token: string;
    try {
      token = await this.issueResetCode(user.id, user.email, version);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError ||
        error instanceof TokenOwnerEmailChangedError
      ) {
        await this.releaseIssuance(email, admission);
      }
      this.logFailure('Failed to store reset code', error);
      return { message: 'Password reset token sent' };
    }

    // Emit event for password reset notification (handled by PasswordEventListener)
    this.eventEmitter.emit('password.reset_requested', {
      userId: user.id,
      email: user.email,
      resetToken: token,
    });

    this.logger.log(`Password reset requested for user ${user.id}`);

    return { message: 'Password reset token sent' };
  }

  /**
   * Validate a password reset token
   */

  async validateResetToken(
    token: string,
    email: string,
    data: ValidateResetTokenDto,
    version: ResetCodeVersion = 'v2',
  ): Promise<{ message: string }> {
    const attempt = await this.chargeAccountAttempt(email);
    await this.settleAttempt(email, attempt, async () => {
      const resetToken = await this.findOwnedLiveCode(token, email, version);
      const current = await this.findResetCode(token, email, version);
      if (current?.id !== resetToken.id) {
        throw new NotFoundException('Invalid reset token');
      }
      if (isTokenExpired(current)) {
        await this.rejectExpired(current.id, email);
      }
    });
    await this.releaseAccountAttempt(email, attempt);

    return { message: 'Valid reset token' };
  }

  /**
   * Reset password using a reset token
   */

  async resetPassword(
    token: string,
    email: string,
    newPassword: string,
    data: ResetPasswordDto,
    ip?: string,
    userAgent?: string,
    version: ResetCodeVersion = 'v2',
  ): Promise<{ message: string }> {
    const attempt = await this.chargeAccountAttempt(email);
    const resetToken = await this.settleAttempt(email, attempt, async () => {
      const owned = await this.findOwnedLiveCode(token, email, version);
      const hashedPassword = await bcrypt.hash(newPassword, 10);
      await this.ensureAttemptLive(email, attempt);
      await this.authRepository.transaction(async (tx) => {
        if (!(await tx.consumeToken(owned.id, normalizeEmail(email)))) {
          throw new NotFoundException('Invalid reset token');
        }
        await tx.updateUser(owned.userId, { passwordHash: hashedPassword });
        await tx.deleteAllUserSessions(owned.userId);
      });
      return owned;
    });

    await this.clearTokenFailures(resetToken.id);
    await this.clearAccountAttempts(email);

    // The reset succeeded with a token delivered to the account's email, so the
    // requester has proven control of the account. Only now is it safe to trust
    // this IP as "known" and suppress future unfamiliar-IP alerts from it.
    // Best-effort — a failure here must not fail the completed reset.
    if (ip) {
      try {
        const knownIp = await this.authRepository.findKnownUserIP(
          resetToken.userId,
          ip,
        );
        if (!knownIp) {
          await this.authRepository.recordUserIP(
            resetToken.userId,
            ip,
            userAgent,
          );
        } else {
          await this.authRepository.touchUserIP(knownIp.id);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Failed to record reset IP: ${message}`);
      }
    }

    return { message: 'Password has been reset successfully' };
  }

  /**
   * Change password for authenticated user
   */
  async changePassword(
    userId: string,
    data: ChangePasswordDto,
    currentSessionId: string,
  ): Promise<{ message: string }> {
    const user = await this.authRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Verify old password
    const isPasswordValid = await bcrypt.compare(
      data.oldPassword,
      user.passwordHash,
    );
    if (!isPasswordValid) {
      throw new BadRequestException('Invalid old password');
    }

    // Ensure new password is different
    const isSameAsOld = await bcrypt.compare(
      data.newPassword,
      user.passwordHash,
    );
    if (isSameAsOld) {
      throw new BadRequestException(
        'New password cannot be the same as old password',
      );
    }

    const hashedPassword = await bcrypt.hash(data.newPassword, 10);

    // Update password and invalidate other sessions atomically
    await this.authRepository.transaction(async (tx) => {
      await tx.lockUserForLiveSession(userId, currentSessionId);
      await tx.updateUser(userId, { passwordHash: hashedPassword });
      await tx.deleteOtherSessions(userId, currentSessionId);
    });

    // Emit events for password changed
    // 1. Custom event for notification (backward compatibility)
    this.eventEmitter.emit('password.changed', {
      userId: user.id,
      email: user.email,
      userName: user.name,
    });

    // 2. Standardized event for analytics/logging
    const passwordChangedEvent: UserPasswordChangedEvent = {
      userId: user.id,
      changedAt: new Date(),
      sessionsInvalidated: true, // We invalidated all other sessions
    };
    this.eventEmitter.emit(
      AppEvents.USER_PASSWORD_CHANGED,
      passwordChangedEvent,
    );

    this.logger.log(`Password changed for user ${user.id}`);

    return { message: 'Password changed successfully' };
  }

  /**
   * Verify a password against a hash
   */
  async verifyPassword(
    plainPassword: string,
    hashedPassword: string,
  ): Promise<boolean> {
    return bcrypt.compare(plainPassword, hashedPassword);
  }

  /**
   * Hash a password
   */
  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, 12);
  }
}
