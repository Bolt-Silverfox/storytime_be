import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  accountIdsWithEmail,
  holdsEmail,
  TokenOwnerEmailChangedError,
  withEmailIdentity,
} from '../../prisma/email-identity';
import type {
  User,
  Profile,
  Avatar,
  Session,
  Token,
  LearningExpectation,
  UserIP,
} from '@prisma/client';
import { OnboardingStatus, Prisma } from '@prisma/client';
import { lockUserForLiveSession } from '../../prisma/live-session';
import { isTokenExpired } from '../services/token-expiry';
import { TokenType } from '../dto/auth.dto';
import {
  IAuthRepository,
  IAuthRepositoryTransaction,
  UserWithProfileAndAvatar,
  UserWithProfileAvatarAndKidCount,
  UserWithLearningExpectations,
  SessionWithUser,
  TokenWithUser,
  UserLinkedAccountInfo,
  ProviderLinkAuthority,
  AccountClaim,
  RegistrationVerification,
} from './auth.repository.interface';

const ONBOARDING_AFTER_RECLAIM: Record<OnboardingStatus, OnboardingStatus> = {
  [OnboardingStatus.account_created]: OnboardingStatus.email_verified,
  [OnboardingStatus.email_verified]: OnboardingStatus.email_verified,
  [OnboardingStatus.profile_setup]: OnboardingStatus.profile_setup,
  [OnboardingStatus.pin_setup]: OnboardingStatus.profile_setup,
};

const reclaimedAccount = (
  replacementPasswordHash: string,
  onboardingStatus: OnboardingStatus,
) => ({
  isEmailVerified: true,
  passwordHash: replacementPasswordHash,
  hasLocalPassword: false,
  pinHash: null,
  onboardingStatus: ONBOARDING_AFTER_RECLAIM[onboardingStatus],
});

@Injectable()
export class PrismaAuthRepository implements IAuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ==================== User Operations ====================

  async findUserByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({ where: { email } });
  }

  async findUserByEmailIgnoringCase(email: string): Promise<User | null> {
    return this.selectAccountByEmail(this.prisma, email);
  }

  private async selectAccountByEmail(
    client: Prisma.TransactionClient,
    email: string,
  ): Promise<User | null> {
    const ids = await accountIdsWithEmail(client, email);
    if (ids.length === 0) return null;
    const loaded = await client.user.findMany({
      where: { id: { in: ids } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const matches = loaded.filter((user) => holdsEmail(user.email, email));
    const lowercase = email.toLowerCase();
    return (
      matches.find((user) => user.email === email) ??
      matches.find((user) => user.email === lowercase) ??
      matches[0] ??
      null
    );
  }

  async findUserByEmailWithRelations(
    email: string,
  ): Promise<UserWithProfileAvatarAndKidCount | null> {
    const account = await this.findUserByEmailIgnoringCase(email);
    if (!account) return null;
    const loaded = await this.prisma.user.findUnique({
      where: { id: account.id },
      include: {
        profile: true,
        avatar: true,
        _count: { select: { kids: true } },
      },
    });
    return loaded && holdsEmail(loaded.email, email) ? loaded : null;
  }

  async findUserById(id: string): Promise<User | null> {
    return this.prisma.user.findUnique({ where: { id } });
  }

  async findUserByIdWithProfile(
    id: string,
  ): Promise<UserWithProfileAndAvatar | null> {
    return this.prisma.user.findFirst({
      where: { id },
      include: { profile: true, avatar: true },
    });
  }

  async findUserByIdWithLearningExpectations(
    id: string,
  ): Promise<UserWithLearningExpectations | null> {
    return this.prisma.user.findUnique({
      where: { id },
      include: {
        profile: true,
        avatar: true,
        learningExpectations: {
          include: {
            learningExpectation: true,
          },
        },
      },
    });
  }

  async findUserByGoogleId(
    googleId: string,
  ): Promise<UserWithProfileAndAvatar | null> {
    return this.prisma.user.findFirst({
      where: { googleId },
      include: { profile: true, avatar: true },
    });
  }

  async findUserByAppleId(
    appleId: string,
  ): Promise<UserWithProfileAndAvatar | null> {
    return this.prisma.user.findFirst({
      where: { appleId },
      include: { profile: true, avatar: true },
    });
  }

  async createUser(data: {
    name: string;
    email: string;
    passwordHash: string;
    hasLocalPassword?: boolean;
    role: string;
    onboardingStatus?: string;
    googleId?: string | null;
    appleId?: string | null;
    isEmailVerified?: boolean;
    verifyFirstRegisteredAt?: Date;
    profile?: { create: { country: string } };
  }): Promise<UserWithProfileAndAvatar> {
    return withEmailIdentity(this.prisma, data.email, null, (tx) =>
      tx.user.create({
        data: data as Parameters<typeof tx.user.create>[0]['data'],
        include: { profile: true, avatar: true },
      }),
    );
  }

  async updateUser(
    id: string,
    data: Partial<{
      passwordHash: string;
      isEmailVerified: boolean;
      onboardingStatus: string;
      googleId: string | null;
      appleId: string | null;
      avatarId: string | null;
    }>,
  ): Promise<User> {
    return this.prisma.user.update({
      where: { id },
      data: data as Parameters<typeof this.prisma.user.update>[0]['data'],
    });
  }

  async updateUserWithRelations(
    id: string,
    data: Partial<{
      passwordHash: string;
      isEmailVerified: boolean;
      onboardingStatus: string;
      googleId: string | null;
      appleId: string | null;
      avatarId: string | null;
    }>,
  ): Promise<UserWithProfileAndAvatar> {
    return this.prisma.user.update({
      where: { id },
      data: data as Parameters<typeof this.prisma.user.update>[0]['data'],
      include: { profile: true, avatar: true },
    });
  }

  async updateUserPreferredCategories(
    userId: string,
    categoryIds: string[],
  ): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        preferredCategories: {
          set: categoryIds.map((id) => ({ id })),
        },
      },
    });
  }

  async countKidsByParentId(parentId: string): Promise<number> {
    return this.prisma.kid.count({ where: { parentId } });
  }

  // ==================== Account Linking Operations ====================

  async findActiveUserById(id: string): Promise<User | null> {
    return this.prisma.user.findUnique({
      where: { id, isDeleted: false },
    });
  }

  async findUserLinkedAccountInfo(
    id: string,
  ): Promise<UserLinkedAccountInfo | null> {
    return this.prisma.user.findUnique({
      where: { id },
      select: {
        email: true,
        googleId: true,
        appleId: true,
        hasLocalPassword: true,
      },
    });
  }

  async linkGoogleAccountIfUnset(
    userId: string,
    googleId: string,
    authority: ProviderLinkAuthority,
  ): Promise<{ count: number }> {
    return this.linkProviderIfUnset(
      userId,
      { googleId: null },
      { googleId },
      { appleId: null },
      authority,
    );
  }

  async linkAppleAccountIfUnset(
    userId: string,
    appleId: string,
    authority: ProviderLinkAuthority,
  ): Promise<{ count: number }> {
    return this.linkProviderIfUnset(
      userId,
      { appleId: null },
      { appleId },
      { googleId: null },
      authority,
    );
  }

  private linkProviderIfUnset(
    userId: string,
    unset: { googleId: null } | { appleId: null },
    subject: { googleId: string } | { appleId: string },
    otherProviderCleared: { googleId: null } | { appleId: null },
    authority: ProviderLinkAuthority,
  ): Promise<{ count: number }> {
    const where = { id: userId, isDeleted: false, ...unset };
    if ('sessionId' in authority) {
      return this.prisma.$transaction(
        async (tx) => {
          const caller = await lockUserForLiveSession(
            tx,
            userId,
            authority.sessionId,
          );
          if (!caller.isEmailVerified) {
            throw new ForbiddenException(
              'Verify your email before linking a sign-in provider',
            );
          }
          return tx.user.updateMany({ where, data: subject });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    }
    const verified = authority;
    return this.prisma.$transaction(
      async (tx) => {
        const [owner] = await tx.$queryRaw<
          { isEmailVerified: boolean; onboardingStatus: OnboardingStatus }[]
        >`
          SELECT "isEmailVerified", "onboardingStatus" FROM users
          WHERE id = ${userId} AND lower(email) = lower(${verified.verifiedEmail})
          FOR UPDATE`;
        if (!owner) return { count: 0 };
        if (owner.isEmailVerified) {
          return tx.user.updateMany({
            where,
            data: { ...subject, isEmailVerified: true },
          });
        }
        if (verified.replacementPasswordHash === undefined) {
          return { count: 0 };
        }
        const linked = await tx.user.updateMany({
          where,
          data: {
            ...subject,
            ...otherProviderCleared,
            ...reclaimedAccount(
              verified.replacementPasswordHash,
              owner.onboardingStatus,
            ),
          },
        });
        if (linked.count === 1) {
          await this.revokeRegistrantFootholds(tx, userId);
        }
        return linked;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  claimUnverifiedAccount(
    userId: string,
    verifiedEmail: string,
    replacementPasswordHash: string,
  ): Promise<AccountClaim> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${userId}`}))`;
        const [owner] = await tx.$queryRaw<
          { isEmailVerified: boolean; onboardingStatus: OnboardingStatus }[]
        >`
          SELECT "isEmailVerified", "onboardingStatus" FROM users
          WHERE id = ${userId} AND lower(email) = lower(${verifiedEmail})
          FOR UPDATE`;
        if (!owner) return 'email-moved';
        if (owner.isEmailVerified) return 'already-verified';
        await tx.user.update({
          where: { id: userId },
          data: {
            googleId: null,
            appleId: null,
            biometricsEnabled: false,
            ...reclaimedAccount(
              replacementPasswordHash,
              owner.onboardingStatus,
            ),
          },
        });
        await this.revokeRegistrantFootholds(tx, userId);
        return 'claimed';
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  async reserveTokenAttempt(
    tokenId: string,
    now: Date,
    maxAttempts: number,
  ): Promise<boolean> {
    const { count } = await this.prisma.token.updateMany({
      where: {
        id: tokenId,
        expiresAt: { gt: now },
        failedAttempts: { lt: maxAttempts },
      },
      data: { failedAttempts: { increment: 1 } },
    });
    return count === 1;
  }

  verifyRegistration({
    userId,
    email,
    tokenId,
    replacementPasswordHash,
    provenPasswordHash,
  }: RegistrationVerification): Promise<boolean> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${userId}`}))`;
        const [owner] = await tx.$queryRaw<
          { onboardingStatus: OnboardingStatus; passwordHash: string }[]
        >`
          SELECT "onboardingStatus", "passwordHash" FROM users
          WHERE id = ${userId} AND lower(email) = lower(${email})
            AND "isEmailVerified" = false
            AND "isSuspended" = false AND "isDeleted" = false
          FOR UPDATE`;
        if (!owner) return false;
        const { count } = await tx.token.deleteMany({
          where: {
            id: tokenId,
            userId,
            type: TokenType.VERIFICATION,
            expiresAt: { gt: new Date() },
          },
        });
        if (count !== 1) return false;
        await tx.user.update({
          where: { id: userId },
          data: {
            isEmailVerified: true,
            onboardingStatus: ONBOARDING_AFTER_RECLAIM[owner.onboardingStatus],
            pinHash: null,
            googleId: null,
            appleId: null,
            biometricsEnabled: false,
            ...(owner.passwordHash === provenPasswordHash
              ? {}
              : {
                  passwordHash: replacementPasswordHash,
                  hasLocalPassword: false,
                }),
          },
        });
        await this.revokeRegistrantFootholds(tx, userId);
        return true;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  private async revokeRegistrantFootholds(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<void> {
    await tx.session.deleteMany({ where: { userId } });
    await tx.deviceToken.deleteMany({ where: { userId } });
  }

  // ==================== Session Operations ====================

  async createSession(data: {
    userId: string;
    token: string;
    expiresAt: Date;
  }): Promise<Session> {
    return this.prisma.session.create({ data });
  }

  async createSessionIfPasswordUnchanged(
    data: { userId: string; token: string; expiresAt: Date },
    passwordHash: string,
  ): Promise<Session | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const [user] = await tx.$queryRaw<{ passwordHash: string }[]>`
          SELECT "passwordHash" FROM users WHERE id = ${data.userId} FOR UPDATE`;
        if (user?.passwordHash !== passwordHash) return null;
        return tx.session.create({ data });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  createSessionForVerifiedEmail(
    data: { userId: string; token: string; expiresAt: Date },
    verifiedEmail: string,
  ): Promise<Session | null> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-upload:${data.userId}`}))`;
        const [holder] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM users
          WHERE id = ${data.userId} AND lower(email) = lower(${verifiedEmail})
            AND "isEmailVerified" = true AND "isSuspended" = false AND "isDeleted" = false
          FOR UPDATE`;
        if (!holder) return null;
        return tx.session.create({ data });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  async recordLastLogin(userId: string): Promise<void> {
    // updateMany so a missing / suspended / deleted user is a silent no-op, not a throw.
    await this.prisma.user.updateMany({
      where: { id: userId, isSuspended: false, isDeleted: false },
      data: { lastLoginAt: new Date() },
    });
  }

  async findSessionByToken(
    hashedToken: string,
  ): Promise<SessionWithUser | null> {
    return this.prisma.session.findUnique({
      where: { token: hashedToken },
      include: {
        user: {
          include: {
            _count: { select: { kids: true } },
          },
        },
      },
    });
  }

  async findSessionById(id: string): Promise<Session | null> {
    return this.prisma.session.findUnique({ where: { id } });
  }

  async deleteSession(id: string): Promise<void> {
    await this.prisma.session.delete({ where: { id } });
  }

  async deleteAllUserSessions(userId: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { userId } });
  }

  async deleteOtherSessions(
    userId: string,
    exceptSessionId: string,
  ): Promise<void> {
    await this.prisma.session.deleteMany({
      where: {
        userId,
        id: { not: exceptSessionId },
      },
    });
  }

  // ==================== Token Operations ====================

  async createToken(data: {
    userId: string;
    token: string;
    expiresAt: Date;
    type: TokenType;
  }): Promise<Token> {
    return this.prisma.token.create({ data });
  }

  async findTokenByHashedToken(
    hashedToken: string,
    type: TokenType,
  ): Promise<TokenWithUser | null> {
    return this.prisma.token.findUnique({
      where: { token: hashedToken, type },
      include: { user: true },
    });
  }

  findTokenById(id: string): Promise<Token | null> {
    return this.prisma.token.findUnique({ where: { id } });
  }

  async findTokensByUserEmail(
    email: string,
    type: TokenType,
  ): Promise<Token[]> {
    const user = await this.findUserByEmailIgnoringCase(email);
    if (!user) return [];
    const tokens = await this.prisma.token.findMany({
      where: { type, userId: user.id },
    });
    if (tokens.length === 0) return tokens;
    const holders = await accountIdsWithEmail(this.prisma, email);
    return holders.includes(user.id) ? tokens : [];
  }

  async deleteToken(id: string): Promise<void> {
    await this.prisma.token.deleteMany({ where: { id } });
  }

  async deleteUserTokensByType(userId: string, type: TokenType): Promise<void> {
    await this.prisma.token.deleteMany({
      where: { userId, type },
    });
  }

  async replaceUserToken(data: {
    id?: string;
    userId: string;
    token: string;
    expiresAt: Date;
    type: TokenType;
    expectedEmail?: string;
  }): Promise<Token> {
    const { expectedEmail, ...tokenData } = data;
    return this.prisma.$transaction(
      async (tx) => {
        const [owner] = await tx.$queryRaw<{ email: string }[]>`
          SELECT email FROM users WHERE id = ${data.userId} FOR UPDATE`;
        if (owner && !holdsEmail(owner.email, expectedEmail)) {
          throw new TokenOwnerEmailChangedError();
        }
        await tx.token.deleteMany({
          where: { userId: data.userId, type: data.type },
        });
        return tx.token.create({ data: tokenData });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  // ==================== Security / IP Tracking Operations ====================

  async findKnownUserIP(
    userId: string,
    ipAddress: string,
  ): Promise<UserIP | null> {
    return this.prisma.userIP.findFirst({
      where: { userId, ipAddress, isDeleted: false },
    });
  }

  async recordUserIP(
    userId: string,
    ipAddress: string,
    userAgent?: string,
  ): Promise<void> {
    await this.prisma.userIP.create({
      data: { userId, ipAddress, userAgent },
    });
  }

  async touchUserIP(id: string): Promise<void> {
    await this.prisma.userIP.update({
      where: { id },
      data: { lastUsed: new Date() },
    });
  }

  // ==================== Profile Operations ====================

  async updateProfile(
    userId: string,
    data: Partial<{
      language: string;
      languageCode: string;
      country: string;
      explicitContent: boolean;
      maxScreenTimeMins: number;
    }>,
  ): Promise<Profile> {
    return this.prisma.profile.update({
      where: { userId },
      data,
    });
  }

  async upsertProfile(
    userId: string,
    updateData: Record<string, unknown>,
    createData: {
      country: string;
      language?: string;
      languageCode?: string;
    },
  ): Promise<Profile> {
    return this.prisma.profile.upsert({
      where: { userId },
      update: updateData,
      create: {
        userId,
        ...createData,
        ...updateData,
      },
    });
  }

  async createProfile(
    userId: string,
    data: { country: string },
  ): Promise<Profile> {
    return this.prisma.profile.create({
      data: { userId, ...data },
    });
  }

  // ==================== Avatar Operations ====================

  async findAvatarByUrl(url: string): Promise<Avatar | null> {
    return this.prisma.avatar.findFirst({ where: { url } });
  }

  findAvatarByName(name: string): Promise<Avatar | null> {
    return this.prisma.avatar.findUnique({ where: { name } });
  }

  async createAvatar(data: {
    url: string;
    name: string;
    isSystemAvatar: boolean;
  }): Promise<Avatar> {
    return this.prisma.avatar.create({ data });
  }

  // ==================== Learning Expectation Operations ====================

  async findActiveLearningExpectations(): Promise<LearningExpectation[]> {
    return this.prisma.learningExpectation.findMany({
      where: {
        isActive: true,
        isDeleted: false,
      },
      orderBy: { name: 'asc' },
    });
  }

  async findLearningExpectationsByIds(
    ids: string[],
  ): Promise<LearningExpectation[]> {
    return this.prisma.learningExpectation.findMany({
      where: {
        id: { in: ids },
        isActive: true,
        isDeleted: false,
      },
    });
  }

  async createUserLearningExpectations(
    userId: string,
    learningExpectationIds: string[],
  ): Promise<void> {
    await this.prisma.userLearningExpectation.createMany({
      data: learningExpectationIds.map((id) => ({
        userId,
        learningExpectationId: id,
      })),
      skipDuplicates: true,
    });
  }

  // ==================== Transaction Support ====================

  async transaction<T>(
    fn: (tx: IAuthRepositoryTransaction) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (prisma) => {
        const tx: IAuthRepositoryTransaction = {
          lockUserForLiveSession: async (userId, sessionId) => {
            await lockUserForLiveSession(prisma, userId, sessionId);
          },
          consumeToken: async (id, expectedEmail) => {
            const [owner] = await prisma.$queryRaw<{ email: string }[]>`
            SELECT users.email FROM users JOIN tokens ON tokens."userId" = users.id
            WHERE tokens.id = ${id} FOR UPDATE OF users`;
            if (owner && !holdsEmail(owner.email, expectedEmail)) return false;
            const [locked] = await prisma.$queryRaw<{ expiresAt: Date }[]>`
            SELECT "expiresAt" FROM "tokens" WHERE "id" = ${id} FOR UPDATE`;
            if (!locked || isTokenExpired(locked)) return false;
            const { count } = await prisma.token.deleteMany({ where: { id } });
            return count > 0;
          },
          updateUser: async (id, data) => {
            return prisma.user.update({
              where: { id },
              data: { ...data, hasLocalPassword: true },
            });
          },
          markEmailVerified: async (userId) => {
            const current = await prisma.user.findUnique({
              where: { id: userId },
              select: { onboardingStatus: true },
            });
            await prisma.user.update({
              where: { id: userId },
              data: {
                isEmailVerified: true,
                ...(current?.onboardingStatus ===
                  OnboardingStatus.account_created && {
                  onboardingStatus: OnboardingStatus.email_verified,
                }),
              },
            });
          },
          deleteAllUserSessions: async (userId) => {
            await prisma.session.deleteMany({ where: { userId } });
          },
          deleteOtherSessions: async (userId, exceptSessionId) => {
            await prisma.session.deleteMany({
              where: {
                userId,
                id: { not: exceptSessionId },
              },
            });
          },
          findActiveUserLinkedProviderFields: async (userId) => {
            return prisma.user.findUnique({
              where: { id: userId, isDeleted: false },
              select: {
                googleId: true,
                appleId: true,
                hasLocalPassword: true,
              },
            });
          },
          unlinkProviderField: async (userId, field) => {
            await prisma.user.update({
              where: { id: userId },
              data: { [field]: null },
            });
          },
        };
        return fn(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }
}
