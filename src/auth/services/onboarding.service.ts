import {
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import {
  CompleteProfileDto,
  UpdateProfileDto,
  UserDto,
  RegisterDto,
  LoginResponseDto,
  RegisterV2ResponseDto,
} from '../dto/auth.dto';
import {
  AUTH_REPOSITORY,
  EmailAlreadyRegisteredError,
  IAuthRepository,
} from '../repositories';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';
import { EmailVerificationService } from './email-verification.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OnboardingStatus, Prisma, Role } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import {
  ResourceAlreadyExistsException,
  InvalidAdminSecretException,
} from '@/shared/exceptions';
import { AppEvents, UserRegisteredEvent } from '@/shared/events';
import { errorKind } from '@/shared/utils/error-kind';

@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);

  constructor(
    @Inject(AUTH_REPOSITORY)
    private readonly authRepository: IAuthRepository,
    private readonly passwordService: PasswordService,
    private readonly tokenService: TokenService,
    private readonly eventEmitter: EventEmitter2,
    private readonly configService: ConfigService,
    private readonly emailVerificationService: EmailVerificationService,
  ) {}

  async register(data: RegisterDto): Promise<LoginResponseDto | null> {
    const { user, hashedPassword } = await this.createAccount(data);
    const tokenData = await this.tokenService.createTokenPair(
      user,
      hashedPassword,
    );

    return {
      user: new UserDto({ ...user, numberOfKids: 0 }),
      jwt: tokenData.jwt,
      refreshToken: tokenData.refreshToken,
    };
  }

  async registerV2(data: RegisterDto): Promise<RegisterV2ResponseDto> {
    const { user } = await this.createAccount(data, {
      verifyFirstRegisteredAt: new Date(),
    });
    return {
      user: new UserDto({ ...user, numberOfKids: 0 }),
      requiresEmailVerification: true,
    };
  }

  private async createAccount(
    data: RegisterDto,
    marker: { verifyFirstRegisteredAt?: Date } = {},
  ) {
    const existingUser = await this.authRepository.findUserByEmailIgnoringCase(
      data.email,
    );
    if (existingUser) {
      throw new ResourceAlreadyExistsException('User', 'email', data.email);
    }

    let role: Role = Role.parent;
    if (data.role === Role.admin) {
      if (data.adminSecret !== this.configService.get<string>('ADMIN_SECRET')) {
        throw new InvalidAdminSecretException();
      }
      role = Role.admin;
    }

    const hashedPassword = await this.passwordService.hashPassword(
      data.password,
    );

    let user: Awaited<ReturnType<IAuthRepository['createUser']>>;
    try {
      user = await this.authRepository.createUser({
        name: data.fullName,
        email: data.email,
        passwordHash: hashedPassword,
        role: role.toString(),
        hasLocalPassword: true,
        onboardingStatus: OnboardingStatus.account_created,
        ...marker,
      });
    } catch (error) {
      if (error instanceof EmailAlreadyRegisteredError) {
        throw new ResourceAlreadyExistsException('User', 'email', data.email);
      }
      throw error;
    }

    // side-effects (notification preferences, etc.) are handled by activity-log and notification-preference listeners

    // Send the email-verification code (creates the verification token + dispatches
    // the email). This mirrors the monolith's authService.register behavior; the
    // refactor previously dropped it and left the USER_REGISTERED listener a stub,
    // so no code was ever sent on signup. Non-fatal: a mail hiccup must not fail an
    // otherwise-successful registration — the user can still use "Resend".
    try {
      await this.emailVerificationService.sendEmailVerification(user.email);
    } catch (err) {
      this.logger.error(
        `Failed to send verification email for user ${user.id} (${errorKind(err)})`,
      );
    }

    // Emit user registration event
    this.eventEmitter.emit(AppEvents.USER_REGISTERED, {
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      registeredAt: user.createdAt,
    } satisfies UserRegisteredEvent);

    // Feed the superadmin live dashboard (green parity: the LOGIN emitter
    // survived the refactor but the SIGNUP one was dropped, so new-user
    // activity and stats never reached the admin SSE stream).
    this.eventEmitter.emit('admin.sse.activity', {
      type: 'SIGNUP',
      userId: user.id,
      email: user.email,
      timestamp: new Date().toISOString(),
    });
    this.eventEmitter.emit('admin.sse.stats', { trigger: 'user_created' });

    return { user, hashedPassword };
  }

  async completeProfile(userId: string, data: CompleteProfileDto) {
    const user = await this.authRepository.findUserByIdWithProfile(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.onboardingStatus === OnboardingStatus.pin_setup) {
      throw new BadRequestException('Onboarding already completed');
    }

    if (data.learningExpectationIds && data.learningExpectationIds.length > 0) {
      const existingExpectations =
        await this.authRepository.findLearningExpectationsByIds(
          data.learningExpectationIds,
        );

      if (existingExpectations.length !== data.learningExpectationIds.length) {
        throw new BadRequestException(
          'Some selected learning expectations do not exist or are inactive',
        );
      }

      await this.authRepository.createUserLearningExpectations(
        userId,
        existingExpectations.map((exp) => exp.id),
      );
    }

    // Handle preferred categories
    if (data.preferredCategories && data.preferredCategories.length > 0) {
      await this.authRepository.updateUserPreferredCategories(
        userId,
        data.preferredCategories,
      );
    }

    const profile = await this.authRepository.updateProfile(userId, {
      language: data.language,
      languageCode: data.languageCode,
    });

    if (data.profileImageUrl) {
      let avatar = await this.authRepository.findAvatarByUrl(
        data.profileImageUrl,
      );

      if (!avatar) {
        const avatarName = `user_${userId}`;
        try {
          avatar = await this.authRepository.createAvatar({
            url: data.profileImageUrl,
            name: avatarName,
            isSystemAvatar: false,
          });
        } catch (error) {
          const nameTaken =
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2002';
          if (!nameTaken) throw error;
          avatar = await this.authRepository.findAvatarByName(avatarName);
          if (!avatar) throw error;
        }
      }

      await this.authRepository.updateUser(userId, { avatarId: avatar.id });
    }

    await this.authRepository.updateUser(userId, {
      onboardingStatus: OnboardingStatus.profile_setup,
    });

    const updatedUser =
      await this.authRepository.findUserByIdWithLearningExpectations(userId);
    if (!updatedUser) {
      throw new NotFoundException('User not found');
    }

    const numberOfKids = await this.authRepository.countKidsByParentId(userId);

    return new UserDto({
      ...updatedUser,
      numberOfKids,
      profile,
    });
  }

  async getLearningExpectations() {
    return this.authRepository.findActiveLearningExpectations();
  }

  async updateProfile(userId: string, data: UpdateProfileDto) {
    const user = await this.authRepository.findUserByIdWithProfile(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const updateData: Record<string, unknown> = {};
    if (data.country !== undefined) updateData.country = data.country;
    if (data.language !== undefined) updateData.language = data.language;
    if (data.languageCode !== undefined)
      updateData.languageCode = data.languageCode;
    if (data.explicitContent !== undefined)
      updateData.explicitContent = data.explicitContent;
    if (data.maxScreenTimeMins !== undefined)
      updateData.maxScreenTimeMins = data.maxScreenTimeMins;

    // Update profile
    if (Object.keys(updateData).length === 0 && !user.profile) {
      return this.authRepository.createProfile(userId, { country: 'NG' });
    }

    const profile = await this.authRepository.upsertProfile(
      userId,
      updateData,
      {
        country: data.country || 'NG',
        language: data.language,
        languageCode: data.languageCode,
      },
    );

    const userWithKids =
      await this.authRepository.findUserByIdWithLearningExpectations(userId);
    if (!userWithKids) {
      throw new NotFoundException('User not found');
    }

    const numberOfKids = await this.authRepository.countKidsByParentId(userId);

    return new UserDto({
      ...userWithKids,
      numberOfKids,
      profile,
    });
  }
}
