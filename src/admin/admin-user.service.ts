import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
} from '@nestjs/common';
import { Role, Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { EmailAlreadyRegisteredError } from '../prisma/email-identity';
import { PaginatedResponseDto } from './dto/admin-responses.dto';
import { UserFilterDto } from './dto/admin-filters.dto';
import {
  CreateAdminDto,
  UpdateUserDto,
  BulkActionDto,
} from './dto/user-management.dto';
import { ResetQuotaDto } from './dto/reset-quota.dto';
import {
  IAdminUserRepository,
  ADMIN_USER_REPOSITORY,
  IAdminPaymentRepository,
  ADMIN_PAYMENT_REPOSITORY,
  AdminUserListItem,
} from './repositories';
import {
  CurrencyTotals,
  addToCurrencyTotals,
} from './utils/revenue-currency.util';
import {
  BASE_CURRENCY,
  FxRateTable,
  bucketConvertedRevenue,
} from './utils/fx-conversion.util';
import { AdminFxRateService } from './admin-fx-rate.service';
import {
  PAID_PLAN_WHERE,
  hasPaidAccess,
  isComplimentarySource,
} from '../subscription/subscription.constants';

/** Per-currency ORIGINAL spend as a plain object, rounded to cents. */
function spendingTotals(
  transactions: { amount: number; currency: string | null }[],
): CurrencyTotals {
  const totals: CurrencyTotals = {};
  for (const txn of transactions) {
    addToCurrencyTotals(totals, txn.currency, txn.amount);
  }
  return totals;
}

/**
 * Headline spend in USD: every payment converts at the FX rate effective on
 * its own date; payments in a currency with no rate are excluded and reported
 * in `unconvertedSpendingByCurrency`. Original amounts stay in spendingByCurrency.
 */
function usdSpend(
  transactions: { amount: number; currency: string | null; createdAt: Date }[],
  table: FxRateTable,
) {
  const bucket = bucketConvertedRevenue(transactions, () => 'all', table).get(
    'all',
  );
  return {
    amountSpent: bucket?.amount ?? 0,
    currency: BASE_CURRENCY,
    unconvertedSpendingByCurrency: bucket?.unconvertedByCurrency ?? {},
  };
}

@Injectable()
export class AdminUserService {
  constructor(
    @Inject(ADMIN_USER_REPOSITORY)
    private readonly userRepo: IAdminUserRepository,
    @Inject(ADMIN_PAYMENT_REPOSITORY)
    private readonly paymentRepo: IAdminPaymentRepository,
    private readonly fxRates: AdminFxRateService,
  ) {}

  async getAllUsers(
    filters: UserFilterDto,
  ): Promise<PaginatedResponseDto<any>> {
    const {
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      search,
      role,
      isEmailVerified,
      isDeleted,
      createdAfter,
      createdBefore,
    } = filters;

    const skip = (page - 1) * limit;

    const where: Prisma.UserWhereInput = {};

    if (search) {
      where.OR = [
        { email: { contains: search, mode: 'insensitive' } },
        { name: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (role) where.role = role;
    if (isEmailVerified !== undefined) where.isEmailVerified = isEmailVerified;

    if (isDeleted !== undefined) where.isDeleted = isDeleted;

    if (createdAfter || createdBefore) {
      where.createdAt = {};
      if (createdAfter) where.createdAt.gte = new Date(createdAfter);
      if (createdBefore) where.createdAt.lte = new Date(createdBefore);
    }

    // Filter by subscription status
    const hasActiveSub = filters.hasActiveSubscription;
    // One `now` for the whole request so the paid / not-paid groups below are
    // exact complements of each other.
    const now = new Date();
    // "Paid" = active, unexpired and NOT the free plan (a plan='free' row is
    // active for ~100 years but is not paid access).
    const activeSubscriptionCriteria: Prisma.SubscriptionWhereInput = {
      ...PAID_PLAN_WHERE,
      status: 'active',
      isDeleted: false,
      OR: [{ endsAt: null }, { endsAt: { gt: now } }],
    };
    if (hasActiveSub !== undefined && hasActiveSub !== null) {
      // Normalize value - handle both boolean and string (query params may come as strings)
      const wantsActiveSubscription =
        hasActiveSub === true || String(hasActiveSub) === 'true';

      if (wantsActiveSubscription) {
        where.subscription = activeSubscriptionCriteria;
      } else {
        // AND (not OR) so a concurrent `search` — which already set where.OR —
        // is preserved. Assigning where.OR here previously clobbered the search
        // filter, so /admin/users/unpaid?search=... silently ignored the search.
        where.AND = [
          {
            OR: [
              { subscription: null },
              { subscription: { NOT: activeSubscriptionCriteria } },
            ],
          },
        ];
      }
    }

    // Build orderBy — handle computed fields that don't map to User columns
    const VALID_USER_SORT_FIELDS = [
      'createdAt',
      'updatedAt',
      'email',
      'name',
      'role',
      'isEmailVerified',
      'isDeleted',
      'isSuspended',
    ] as const;
    const NULLABLE_SORT_FIELDS = ['lastLoginAt'] as const;

    let orderBy: Prisma.UserOrderByWithRelationInput;
    if (sortBy === 'isPaidUser') {
      // Sort by subscription status (relation-based ordering)
      orderBy = { subscription: { status: sortOrder } };
    } else if (
      NULLABLE_SORT_FIELDS.includes(
        sortBy as (typeof NULLABLE_SORT_FIELDS)[number],
      )
    ) {
      // Never-logged-in users (null) always sort last.
      orderBy = { [sortBy]: { sort: sortOrder, nulls: 'last' } };
    } else if (
      VALID_USER_SORT_FIELDS.includes(
        sortBy as (typeof VALID_USER_SORT_FIELDS)[number],
      )
    ) {
      orderBy = { [sortBy]: sortOrder };
    } else {
      orderBy = { createdAt: sortOrder };
    }

    // paidFirst only has meaning when the caller has not already narrowed to
    // paid / unpaid via hasActiveSubscription.
    const paidFirst =
      filters.paidFirst === true &&
      (hasActiveSub === undefined || hasActiveSub === null);

    const usersPage = paidFirst
      ? this.findPaidFirstPage(
          where,
          activeSubscriptionCriteria,
          orderBy,
          skip,
          limit,
        )
      : Promise.all([
          this.userRepo.findManyWithDetails({
            where,
            skip,
            take: limit,
            orderBy,
          }),
          this.userRepo.count(where),
        ]);
    const [[users, total], fxTable] = await Promise.all([
      usersPage,
      this.fxRates.getRateTable(),
    ]);

    // One grouped query for the whole page (no N+1).
    const lastActivity =
      users.length > 0
        ? await this.userRepo.findLastActivityByUserIds(users.map((u) => u.id))
        : new Map<string, Date>();

    return {
      data: users.map((user) => {
        // Sanitize user object - exclude sensitive fields
        const {
          passwordHash, // eslint-disable-line @typescript-eslint/no-unused-vars
          pinHash, // eslint-disable-line @typescript-eslint/no-unused-vars
          kids, // eslint-disable-line @typescript-eslint/no-unused-vars
          paymentTransactions, // eslint-disable-line @typescript-eslint/no-unused-vars
          usage, // eslint-disable-line @typescript-eslint/no-unused-vars
          subscription, // eslint-disable-line @typescript-eslint/no-unused-vars
          ...safeUser
        } = user;

        // Calculate metrics
        const creditUsed = user.usage?.elevenLabsCount || 0;
        const activityLength = user.kids.reduce(
          (total, kid) =>
            total +
            kid.screenTimeSessions.reduce(
              (sum, s) => sum + (s.duration || 0),
              0,
            ),
          0,
        );
        // spendingByCurrency = original amounts; amountSpent = USD-converted.
        const spendingByCurrency = spendingTotals(user.paymentTransactions);
        const { amountSpent, currency, unconvertedSpendingByCurrency } =
          usdSpend(user.paymentTransactions, fxTable);

        const hasActiveSubscription = hasPaidAccess(user.subscription);

        return {
          ...safeUser,
          registrationDate: user.createdAt,
          activityLength,
          creditUsed,
          amountSpent,
          currency,
          spendingByCurrency,
          unconvertedSpendingByCurrency,
          // Access, not payment: true for anyone with active paid ACCESS,
          // including complimentary grants (gating is unchanged).
          isPaidUser: hasActiveSubscription,
          // True when that active access is not a real store purchase.
          isComplimentary:
            hasActiveSubscription &&
            isComplimentarySource(user.subscription?.source),
          activeSubscription: hasActiveSubscription ? user.subscription : null,
          lastActiveAt: latestOf(lastActivity.get(user.id), user.lastLoginAt),
          kidsCount: user._count.kids,
          sessionsCount: user._count.auth,
          favoritesCount: user._count.parentFavorites,
          transactionsCount: user._count.paymentTransactions,
        };
      }),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * One page of users with active-paid subscribers first, then the rest, each
   * group in `orderBy` (+ `id` as a tiebreaker so pages never overlap or skip).
   * The paid group is a prefix of the full ordering, so a page is the paid
   * slice [skip, paidTotal) followed by the head of the free group.
   */
  private async findPaidFirstPage(
    where: Prisma.UserWhereInput,
    activeSubscriptionCriteria: Prisma.SubscriptionWhereInput,
    orderBy: Prisma.UserOrderByWithRelationInput,
    skip: number,
    take: number,
  ) {
    const paidWhere: Prisma.UserWhereInput = {
      AND: [where, { subscription: activeSubscriptionCriteria }],
    };
    const freeWhere: Prisma.UserWhereInput = {
      AND: [
        where,
        {
          OR: [
            { subscription: null },
            { subscription: { NOT: activeSubscriptionCriteria } },
          ],
        },
      ],
    };
    const stableOrder = [orderBy, { id: 'asc' as const }];
    const fetch = (w: Prisma.UserWhereInput, s: number, t: number) =>
      this.userRepo.findManyWithDetails({
        where: w,
        skip: s,
        take: t,
        orderBy: stableOrder,
      });

    const [paidTotal, freeTotal] = await Promise.all([
      this.userRepo.count(paidWhere),
      this.userRepo.count(freeWhere),
    ]);

    let users: AdminUserListItem[] = [];
    if (skip < paidTotal) {
      const paidTake = Math.min(take, paidTotal - skip);
      users = await fetch(paidWhere, skip, paidTake);
      if (take > paidTake) {
        users = users.concat(await fetch(freeWhere, 0, take - paidTake));
      }
    } else {
      users = await fetch(freeWhere, skip - paidTotal, take);
    }
    return [users, paidTotal + freeTotal] as const;
  }

  async getUserById(userId: string): Promise<any> {
    const user = await this.userRepo.findByIdWithDetails(userId);

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    // Check if user has active subscription
    const hasActiveSubscription = hasPaidAccess(user.subscription);

    const userTransactions =
      await this.paymentRepo.findSuccessfulByUser(userId);
    const fxTable = await this.fxRates.getRateTable();
    const spendingByCurrency = spendingTotals(userTransactions);
    const { amountSpent, currency, unconvertedSpendingByCurrency } = usdSpend(
      userTransactions,
      fxTable,
    );

    // Resolve the granting admin's name (no FK on grantedByAdminId).
    const grantedByAdminId = user.subscription?.grantedByAdminId ?? null;
    const grantedBy = grantedByAdminId
      ? await this.userRepo.findById(grantedByAdminId)
      : null;
    const subscription = user.subscription
      ? {
          ...user.subscription,
          isComplimentary: isComplimentarySource(user.subscription.source),
          grantedByAdminName: grantedBy?.name ?? null,
        }
      : null;

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { passwordHash, pinHash, ...safeUser } = user;

    const lastActivity = await this.userRepo.findLastActivityByUserIds([
      userId,
    ]);

    return {
      ...safeUser,
      subscription,
      lastActiveAt: latestOf(lastActivity.get(userId), user.lastLoginAt),
      isPaidUser: hasActiveSubscription,
      isComplimentary:
        hasActiveSubscription &&
        isComplimentarySource(user.subscription?.source),
      amountSpent,
      currency,
      spendingByCurrency,
      unconvertedSpendingByCurrency,
      stats: {
        sessionsCount: user._count.auth,
        favoritesCount: user._count.parentFavorites,
        voicesCount: user._count.voices,
        ticketsCount: user._count.supportTickets,
        transactionsCount: user._count.paymentTransactions,
      },
      _count: undefined,
    };
  }

  async createAdmin(data: CreateAdminDto): Promise<any> {
    const existingUser = await this.userRepo.findByEmail(data.email);

    if (existingUser) {
      throw new ConflictException('User with this email already exists');
    }

    const passwordHash = await bcrypt.hash(data.password, 10);

    try {
      return await this.userRepo.createAdmin({
        email: data.email,
        passwordHash,
        name: data.name,
      });
    } catch (error) {
      if (error instanceof EmailAlreadyRegisteredError) {
        throw new ConflictException('User with this email already exists');
      }
      throw error;
    }
  }

  async updateUser(
    userId: string,
    data: UpdateUserDto,
    currentAdminId?: string,
  ): Promise<any> {
    // Safety check: prevent self-demotion
    if (userId === currentAdminId && data.role && data.role !== Role.admin) {
      throw new BadRequestException(
        'You cannot demote yourself from admin status.',
      );
    }

    const user = await this.userRepo.findById(userId);

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const updateData: Prisma.UserUpdateInput = {
      ...(data.name && { name: data.name }),
      ...(data.role && { role: data.role }),
      ...(data.email && { email: data.email }),
    };

    try {
      return await this.userRepo.updateUserFields(userId, updateData);
    } catch (error) {
      if (error instanceof EmailAlreadyRegisteredError) {
        throw new ConflictException('Email already in use');
      }
      throw error;
    }
  }

  async deleteUser(
    userId: string,
    permanent: boolean = false,
    currentAdminId?: string,
  ): Promise<any> {
    // Safety check: prevent self-deletion
    if (userId === currentAdminId) {
      throw new BadRequestException('You cannot delete your own account.');
    }

    const user = await this.userRepo.findById(userId);

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    if (permanent) {
      return this.userRepo.hardDeleteUser(userId);
    } else {
      return this.userRepo.softDeleteUser(userId);
    }
  }

  async restoreUser(userId: string): Promise<any> {
    const user = await this.userRepo.findById(userId);

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    return this.userRepo.restoreUser(userId);
  }

  async bulkUserAction(data: BulkActionDto): Promise<{ count: number }> {
    const { userIds, action } = data;

    switch (action) {
      case 'delete': {
        const deleteResult = await this.userRepo.bulkSoftDelete(userIds);
        return { count: deleteResult.count };
      }

      case 'restore': {
        const restoreResult = await this.userRepo.bulkRestore(userIds);
        return { count: restoreResult.count };
      }

      case 'verify': {
        const verifyResult = await this.userRepo.bulkVerify(userIds);
        return { count: verifyResult.count };
      }

      default:
        throw new BadRequestException('Invalid action');
    }
  }

  async suspendUser(userId: string): Promise<any> {
    const user = await this.userRepo.findById(userId);

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    if (user.isSuspended) {
      throw new BadRequestException('User is already suspended');
    }

    if (user.role === Role.admin) {
      throw new BadRequestException('Cannot suspend an admin user');
    }

    return this.userRepo.suspendUser(userId);
  }

  async unsuspendUser(userId: string): Promise<any> {
    const user = await this.userRepo.findById(userId);

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    if (!user.isSuspended) {
      throw new BadRequestException('User is not suspended');
    }

    return this.userRepo.unsuspendUser(userId);
  }

  async resetUserQuota(userId: string, body: ResetQuotaDto) {
    const usage = await this.userRepo.findUserUsage(userId);

    if (!usage) {
      throw new NotFoundException('User usage record not found');
    }

    const updateData: Prisma.UserUsageUpdateInput = {};

    if (body.resetStoryQuota) updateData.uniqueStoriesRead = 0;
    if (body.resetBonusStories) updateData.bonusStories = 0;
    if (body.resetElevenLabsCount) updateData.elevenLabsCount = 0;
    if (body.resetGeminiStory) updateData.geminiStoryCount = 0;
    if (body.resetGeminiImage) updateData.geminiImageCount = 0;
    if (body.resetVoiceLock) {
      updateData.selectedSecondVoice = { disconnect: true };
      updateData.elevenLabsTrialStory = { disconnect: true };
    }

    if (Object.keys(updateData).length === 0) {
      throw new BadRequestException('No quota fields selected for reset');
    }

    return this.userRepo.updateUserUsage(userId, updateData);
  }
}

/** Greatest of the given dates, or null when none is set. */
function latestOf(...dates: Array<Date | null | undefined>): Date | null {
  let best: Date | null = null;
  for (const d of dates) if (d && (!best || d > best)) best = d;
  return best;
}
