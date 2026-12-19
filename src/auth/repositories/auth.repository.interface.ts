import type {
  User,
  Profile,
  Avatar,
  Session,
  Token,
  LearningExpectation,
  UserIP,
} from '@prisma/client';
import { TokenType } from '../dto/auth.dto';

// ==================== User Types ====================
export interface UserWithProfileAndAvatar extends User {
  profile: Profile | null;
  avatar: Avatar | null;
}

export interface UserWithProfileAvatarAndKidCount extends UserWithProfileAndAvatar {
  _count: { kids: number };
}

export interface UserWithLearningExpectations extends User {
  profile: Profile | null;
  avatar: Avatar | null;
  learningExpectations: Array<{
    learningExpectation: LearningExpectation;
  }>;
}

// ==================== Session Types ====================
export interface SessionWithUser extends Session {
  user: User & { _count: { kids: number } };
}

// ==================== Token Types ====================
export interface TokenWithUser extends Token {
  user: User;
}

// ==================== Account Linking Types ====================
export interface UserLinkedProviderFields {
  googleId: string | null;
  appleId: string | null;
  hasLocalPassword: boolean;
}

export interface UserLinkedAccountInfo extends UserLinkedProviderFields {
  email: string;
}

export type LinkableProviderField = 'googleId' | 'appleId';

// ==================== Repository Interface ====================
export interface VerifiedEmailLink {
  verifiedEmail: string;
  replacementPasswordHash?: string;
}

export type ProviderLinkAuthority = VerifiedEmailLink | { sessionId: string };

export type AccountClaim = 'claimed' | 'already-verified' | 'email-moved';

export interface RegistrationVerification {
  userId: string;
  email: string;
  tokenId: string;
  replacementPasswordHash: string;
  provenPasswordHash: string | null;
}

export interface IAuthRepository {
  // User operations
  findUserByEmail(email: string): Promise<User | null>;
  findUserByEmailIgnoringCase(email: string): Promise<User | null>;
  findUserByEmailWithRelations(
    email: string,
  ): Promise<UserWithProfileAvatarAndKidCount | null>;
  findUserById(id: string): Promise<User | null>;
  findUserByIdWithProfile(id: string): Promise<UserWithProfileAndAvatar | null>;
  findUserByIdWithLearningExpectations(
    id: string,
  ): Promise<UserWithLearningExpectations | null>;
  findUserByGoogleId(
    googleId: string,
  ): Promise<UserWithProfileAndAvatar | null>;
  findUserByAppleId(appleId: string): Promise<UserWithProfileAndAvatar | null>;
  createUser(data: {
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
  }): Promise<UserWithProfileAndAvatar>;
  updateUser(
    id: string,
    data: Partial<{
      passwordHash: string;
      isEmailVerified: boolean;
      onboardingStatus: string;
      googleId: string | null;
      appleId: string | null;
      avatarId: string | null;
    }>,
  ): Promise<User>;
  updateUserWithRelations(
    id: string,
    data: Partial<{
      passwordHash: string;
      isEmailVerified: boolean;
      onboardingStatus: string;
      googleId: string | null;
      appleId: string | null;
      avatarId: string | null;
    }>,
  ): Promise<UserWithProfileAndAvatar>;
  updateUserPreferredCategories(
    userId: string,
    categoryIds: string[],
  ): Promise<void>;
  countKidsByParentId(parentId: string): Promise<number>;

  // Account linking operations
  findActiveUserById(id: string): Promise<User | null>;
  findUserLinkedAccountInfo(id: string): Promise<UserLinkedAccountInfo | null>;
  linkGoogleAccountIfUnset(
    userId: string,
    googleId: string,
    authority: ProviderLinkAuthority,
  ): Promise<{ count: number }>;
  linkAppleAccountIfUnset(
    userId: string,
    appleId: string,
    authority: ProviderLinkAuthority,
  ): Promise<{ count: number }>;
  claimUnverifiedAccount(
    userId: string,
    verifiedEmail: string,
    replacementPasswordHash: string,
  ): Promise<AccountClaim>;
  reserveTokenAttempt(
    tokenId: string,
    now: Date,
    maxAttempts: number,
  ): Promise<boolean>;
  verifyRegistration(input: RegistrationVerification): Promise<boolean>;

  // Session operations
  createSession(data: {
    userId: string;
    token: string;
    expiresAt: Date;
  }): Promise<Session>;
  createSessionIfPasswordUnchanged(
    data: { userId: string; token: string; expiresAt: Date },
    passwordHash: string,
  ): Promise<Session | null>;
  createSessionForVerifiedEmail(
    data: { userId: string; token: string; expiresAt: Date },
    verifiedEmail: string,
  ): Promise<Session | null>;
  /**
   * Stamp User.lastLoginAt = now for an active (not suspended / deleted) user.
   * Callers treat this as best-effort.
   */
  recordLastLogin(userId: string): Promise<void>;
  findSessionByToken(hashedToken: string): Promise<SessionWithUser | null>;
  findSessionById(id: string): Promise<Session | null>;
  deleteSession(id: string): Promise<void>;
  deleteAllUserSessions(userId: string): Promise<void>;
  deleteOtherSessions(userId: string, exceptSessionId: string): Promise<void>;

  // Security / IP tracking operations
  findKnownUserIP(userId: string, ipAddress: string): Promise<UserIP | null>;
  recordUserIP(
    userId: string,
    ipAddress: string,
    userAgent?: string,
  ): Promise<void>;
  touchUserIP(id: string): Promise<void>;

  // Token operations
  createToken(data: {
    userId: string;
    token: string;
    expiresAt: Date;
    type: TokenType;
  }): Promise<Token>;
  findTokenByHashedToken(
    hashedToken: string,
    type: TokenType,
  ): Promise<TokenWithUser | null>;
  findTokensByUserEmail(email: string, type: TokenType): Promise<Token[]>;
  findTokenById(id: string): Promise<Token | null>;
  deleteToken(id: string): Promise<void>;
  deleteUserTokensByType(userId: string, type: TokenType): Promise<void>;
  replaceUserToken(data: {
    id?: string;
    userId: string;
    token: string;
    expiresAt: Date;
    type: TokenType;
    expectedEmail?: string;
  }): Promise<Token>;

  // Profile operations
  updateProfile(
    userId: string,
    data: Partial<{
      language: string;
      languageCode: string;
      country: string;
      explicitContent: boolean;
      maxScreenTimeMins: number;
    }>,
  ): Promise<Profile>;
  upsertProfile(
    userId: string,
    updateData: Record<string, unknown>,
    createData: {
      country: string;
      language?: string;
      languageCode?: string;
    },
  ): Promise<Profile>;
  createProfile(userId: string, data: { country: string }): Promise<Profile>;

  // Avatar operations
  findAvatarByUrl(url: string): Promise<Avatar | null>;
  findAvatarByName(name: string): Promise<Avatar | null>;
  createAvatar(data: {
    url: string;
    name: string;
    isSystemAvatar: boolean;
  }): Promise<Avatar>;

  // Learning Expectation operations
  findActiveLearningExpectations(): Promise<LearningExpectation[]>;
  findLearningExpectationsByIds(ids: string[]): Promise<LearningExpectation[]>;
  createUserLearningExpectations(
    userId: string,
    learningExpectationIds: string[],
  ): Promise<void>;

  // Transaction support
  transaction<T>(
    fn: (tx: IAuthRepositoryTransaction) => Promise<T>,
  ): Promise<T>;
}

export interface IAuthRepositoryTransaction {
  lockUserForLiveSession(userId: string, sessionId: string): Promise<void>;
  consumeToken(id: string, expectedEmail?: string): Promise<boolean>;
  updateUser(id: string, data: { passwordHash: string }): Promise<User>;
  markEmailVerified(userId: string): Promise<void>;
  deleteAllUserSessions(userId: string): Promise<void>;
  deleteOtherSessions(userId: string, exceptSessionId: string): Promise<void>;
  findActiveUserLinkedProviderFields(
    userId: string,
  ): Promise<UserLinkedProviderFields | null>;
  unlinkProviderField(
    userId: string,
    field: LinkableProviderField,
  ): Promise<void>;
}

export {
  EmailAlreadyRegisteredError,
  TokenOwnerEmailChangedError,
} from '../../prisma/email-identity';

export const AUTH_REPOSITORY = Symbol('AUTH_REPOSITORY');
