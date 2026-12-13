import {
  Injectable,
  Inject,
  Logger,
  BadRequestException,
  UnauthorizedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cache } from 'cache-manager';
import { TokenService } from './token.service';
import { PasswordService } from './password.service';
import { OAuth2Client } from 'google-auth-library';
import { GoogleOAuthProfile } from '@/shared/types';
import { UserDto } from '../dto/auth.dto';
import appleSigninAuth from 'apple-signin-auth';
import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { Prisma, Role, User } from '@prisma/client';
import {
  AUTH_REPOSITORY,
  EmailAlreadyRegisteredError,
  IAuthRepository,
  ProviderLinkResult,
  UserWithProfileAndAvatar,
  VerifiedEmailLink,
} from '../repositories';
import { errorKind } from '@/shared/utils/error-kind';
import { invalidateKidList } from '@/kid/kid-list-cache';
import { AppEvents } from '@/shared/events';

const KID_LIST_INVALIDATION_WAIT_MS = 1000;

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

interface OAuthPayload {
  googleId?: string;
  appleId?: string;
  email: string;
  picture?: string | null;
  name?: string | null;
  emailVerified?: boolean;
}

@Injectable()
export class OAuthService {
  private readonly logger = new Logger(OAuthService.name);
  private googleClient: OAuth2Client;

  constructor(
    @Inject(AUTH_REPOSITORY)
    private readonly authRepository: IAuthRepository,
    private readonly tokenService: TokenService,
    private readonly passwordService: PasswordService,
    private readonly configService: ConfigService,
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    private readonly eventEmitter: EventEmitter2,
  ) {
    const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    if (clientId) {
      this.googleClient = new OAuth2Client(clientId);
    }
  }

  // ==================== GOOGLE OAUTH ====================

  async loginWithGoogleIdToken(idToken: string) {
    if (!idToken) {
      throw new BadRequestException('id_token is required');
    }

    if (!this.googleClient) {
      throw new ServiceUnavailableException('Google client not configured');
    }

    const validAudiences = [
      this.configService.get<string>('GOOGLE_CLIENT_ID'),
      this.configService.get<string>('GOOGLE_WEB_CLIENT_ID'),
      this.configService.get<string>('GOOGLE_ANDROID_CLIENT_ID'),
      this.configService.get<string>('GOOGLE_IOS_CLIENT_ID'),
    ].filter((id): id is string => Boolean(id));

    let ticket;
    try {
      ticket = await this.googleClient.verifyIdToken({
        idToken,
        audience: validAudiences,
      });
    } catch (err) {
      this.logger.error(
        `Google id_token verification failed (${errorKind(err)})`,
      );
      this.logger.debug(
        `Expected audiences: ${JSON.stringify(validAudiences)}`,
      );
      throw new UnauthorizedException('Invalid Google id_token');
    }

    const payload = ticket.getPayload();
    if (!payload || !payload.email) {
      throw new UnauthorizedException('Invalid Google token payload');
    }

    const googlePayload: OAuthPayload = {
      googleId: payload.sub,
      email: payload.email,
      picture: payload.picture || null,
      name:
        `${payload.given_name || ''} ${payload.family_name || ''}`.trim() ||
        payload.name ||
        null,
      emailVerified: payload.email_verified === true,
    };

    return this.upsertOrReturnUserFromOAuthPayload(googlePayload);
  }

  async handleGoogleOAuthPayload(payload: GoogleOAuthProfile) {
    return this.upsertOrReturnUserFromOAuthPayload({
      googleId: payload.providerId,
      email: payload.email,
      picture: payload.picture,
      name:
        `${payload.firstName || ''} ${payload.lastName || ''}`.trim() ||
        undefined,
      emailVerified: payload.emailVerified,
    });
  }

  // ==================== APPLE OAUTH ====================

  async loginWithAppleIdToken(
    idToken: string,
    firstName?: string,
    lastName?: string,
  ) {
    if (!idToken) {
      throw new BadRequestException('id_token is required');
    }

    try {
      const appleAudience = [
        this.configService.get<string>('APPLE_CLIENT_ID'),
        this.configService.get<string>('APPLE_SERVICE_ID'),
      ].filter((id): id is string => Boolean(id));

      const {
        sub: appleId,
        email,
        email_verified,
      } = await appleSigninAuth.verifyIdToken(idToken, {
        audience: appleAudience,
        ignoreExpiration: false,
      });

      const name =
        firstName && lastName ? `${firstName} ${lastName}` : undefined;

      return this.upsertOrReturnUserFromOAuthPayload({
        appleId,
        email,
        emailVerified: email_verified === 'true' || email_verified === true,
        name,
      });
    } catch (err) {
      this.logger.error(
        `Apple id_token verification failed (${errorKind(err)})`,
      );
      throw new UnauthorizedException('Invalid Apple id_token');
    }
  }

  private findUserByProviderSubject(
    googleId: string | undefined,
    appleId: string | undefined,
  ): Promise<UserWithProfileAndAvatar | null> {
    if (googleId) return this.authRepository.findUserByGoogleId(googleId);
    if (appleId) return this.authRepository.findUserByAppleId(appleId);
    return Promise.resolve(null);
  }

  private async linkVerifiedProvider(
    existing: Pick<User, 'id' | 'googleId' | 'appleId' | 'isEmailVerified'>,
    verifiedEmail: string,
    googleId: string | undefined,
    appleId: string | undefined,
  ): Promise<UserWithProfileAndAvatar | null> {
    const linkAs = async (): Promise<VerifiedEmailLink> =>
      existing.isEmailVerified
        ? { verifiedEmail }
        : {
            verifiedEmail,
            replacementPasswordHash: await this.unguessablePasswordHash(),
          };
    const linked =
      googleId && existing.googleId === null
        ? await this.linkUnlessTaken(async () =>
            this.authRepository.linkGoogleAccountIfUnset(
              existing.id,
              googleId,
              await linkAs(),
            ),
          )
        : !googleId && appleId && existing.appleId === null
          ? await this.linkUnlessTaken(async () =>
              this.authRepository.linkAppleAccountIfUnset(
                existing.id,
                appleId,
                await linkAs(),
              ),
            )
          : null;
    if (linked) {
      if (linked.retiredVoiceIds?.length) {
        this.eventEmitter.emit(AppEvents.USER_VOICES_RETIRED, {
          userId: existing.id,
          voiceIds: linked.retiredVoiceIds,
        });
      }
      await this.invalidateKidLists(linked.parentsWithClearedKidVoices ?? []);
      return this.authRepository.findUserByIdWithProfile(existing.id);
    }
    const holder = await this.findUserByProviderSubject(googleId, appleId);
    return holder?.id === existing.id ? holder : null;
  }

  private async invalidateKidLists(parentIds: string[]): Promise<void> {
    if (parentIds.length === 0) return;
    const deletions = Promise.allSettled(
      parentIds.map(async (parentId) => {
        if (!(await invalidateKidList(this.cacheManager, parentId))) {
          throw new Error('generation not stored');
        }
      }),
    ).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger.warn(
            `Kid list cache not cleared after a takeover: ${errorKind(result.reason)}`,
          );
        }
      }
    });
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn(
          `Kid list cache clearing still pending after ${KID_LIST_INVALIDATION_WAIT_MS}ms; continuing the sign-in`,
        );
        resolve();
      }, KID_LIST_INVALIDATION_WAIT_MS);
    });
    await Promise.race([deletions, bound]);
    clearTimeout(timer);
  }

  private unguessablePasswordHash(): Promise<string> {
    return this.passwordService.hashPassword(
      crypto.randomBytes(16).toString('hex'),
    );
  }

  private async linkUnlessTaken(
    link: () => Promise<ProviderLinkResult>,
  ): Promise<ProviderLinkResult | null> {
    try {
      const linked = await link();
      return linked.count === 1 ? linked : null;
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  // ==================== INTERNAL: Unified OAuth upsert logic ====================

  private async upsertOrReturnUserFromOAuthPayload(payload: OAuthPayload) {
    const { googleId, appleId, picture, name, emailVerified } = payload;
    const sentEmail = payload.email?.trim();
    const email = sentEmail?.toLowerCase();

    let user: UserWithProfileAndAvatar | null = null;

    // 1. Try find by googleId or appleId
    user = await this.findUserByProviderSubject(googleId, appleId);

    if (!user && !sentEmail) {
      throw new BadRequestException('An email address is required to sign in');
    }

    // 2. Try find by email
    if (!user) {
      const existing =
        await this.authRepository.findUserByEmailIgnoringCase(sentEmail);

      if (existing) {
        user =
          emailVerified === true
            ? await this.linkVerifiedProvider(
                existing,
                sentEmail,
                googleId,
                appleId,
              )
            : null;
        if (!user) {
          throw new UnauthorizedException(
            'Sign in with your password to link this provider',
          );
        }
      }
    }

    // 3. Create new user
    if (!user) {
      if (emailVerified !== true) {
        throw new BadRequestException(
          'Your email is not verified with the sign-in provider. Verify it there or choose another sign-in method.',
        );
      }
      const hashedPassword = await this.unguessablePasswordHash();

      try {
        user = await this.authRepository.createUser({
          name: name || email || 'User',
          email,
          passwordHash: hashedPassword,
          isEmailVerified: true,
          googleId: googleId || null,
          appleId: appleId || null,
          role: Role.parent,
          profile: {
            create: {
              country: 'NG',
            },
          },
        });
      } catch (error) {
        if (
          !isUniqueViolation(error) &&
          !(error instanceof EmailAlreadyRegisteredError)
        ) {
          throw error;
        }
        user = await this.findUserByProviderSubject(googleId, appleId);
        if (!user) {
          throw new UnauthorizedException(
            'Sign in with your password to link this provider',
          );
        }
      }

      // side-effects are handled by event listeners
    }

    if (!user.isEmailVerified) {
      throw new BadRequestException(
        'Email not verified. Please check your inbox.',
      );
    }

    // 4. Handle avatar from OAuth picture
    if (picture) {
      let avatar = await this.authRepository.findAvatarByUrl(picture);

      if (!avatar) {
        const avatarName = `oauth_${googleId || appleId || user.id}`;
        try {
          avatar = await this.authRepository.createAvatar({
            url: picture,
            name: avatarName,
            isSystemAvatar: false,
          });
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          avatar = await this.authRepository.findAvatarByName(avatarName);
          if (!avatar) throw error;
        }
      }

      if (user.avatarId !== avatar.id) {
        user = await this.authRepository.updateUserWithRelations(user.id, {
          avatarId: avatar.id,
        });
      }
    }

    // 6. Build response
    const numberOfKids = await this.authRepository.countKidsByParentId(user.id);

    const userDto = new UserDto({ ...user, numberOfKids });
    const tokenData = await this.tokenService.createTokenPair(userDto);

    return {
      user: userDto,
      jwt: tokenData.jwt,
      refreshToken: tokenData.refreshToken,
    };
  }
}
