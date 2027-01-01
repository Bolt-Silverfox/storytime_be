import { Injectable } from '@nestjs/common';
import { liveDailyChallengeAssignment } from './live-daily-challenge-assignment';
import { PrismaService } from '@/prisma/prisma.service';
import {
  Story,
  StoryImage,
  StoryBranch,
  StoryProgress,
  UserStoryProgress,
  Favorite,
  DailyChallenge,
  DailyChallengeAssignment,
  StoryPath,
  Category,
  Theme,
  Season,
  DownloadedStory,
  RestrictedStory,
  ParentRecommendation,
  UserUsage,
  Kid,
  User,
  Voice,
  Prisma,
} from '@prisma/client';
import {
  IStoryRepository,
  StoryWithRelations,
  KidWithPreferences,
  UserWithPreferences,
  DailyChallengeWithStory,
  DailyChallengeAssignmentWithChallenge,
  DailyChallengeCandidate,
  DailyChallengeWithStoryVisibility,
  DailyChallengeDay,
  StoryProgressWithStory,
  UserStoryProgressWithStory,
  DownloadedStoryWithStory,
  RestrictedStoryWithStory,
  ParentRecommendationWithRelations,
  FavoriteWithStory,
  CategoryWithCount,
  StoryWithCreatorParent,
} from './story.repository.interface';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECTION_MAX_WAIT_MS = 10_000;
const DAY_SECTION_TIMEOUT_MS = 30_000;
const STORY_VISIBILITY = {
  story: { select: { isPublished: true, isDeleted: true } },
} as const;

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';

const isRetryableDayConflict = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  (error.code === 'P2002' ||
    error.code === 'P2034' ||
    (error.code === 'P2010' &&
      ['40001', '40P01'].includes(String(error.meta?.code))));

@Injectable()
export class PrismaStoryRepository implements IStoryRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ==================== Story CRUD Operations ====================

  async findStoryById(
    id: string,
    includeDeleted = false,
  ): Promise<Story | null> {
    return this.prisma.story.findFirst({
      where: {
        id,
        ...(includeDeleted ? {} : { isDeleted: false }),
      },
    });
  }

  async findStoryByIdWithRelations(
    id: string,
    includeDeleted = false,
  ): Promise<StoryWithRelations | null> {
    return this.prisma.story.findFirst({
      where: {
        id,
        ...(includeDeleted ? {} : { isDeleted: false }),
      },
      include: {
        images: true,
        branches: true,
        categories: true,
        themes: true,
        seasons: true,
        questions: { select: { id: true } },
      },
    });
  }

  async findStoryByIdWithCreatorParent(
    id: string,
    includeDeleted = false,
  ): Promise<StoryWithCreatorParent | null> {
    return this.prisma.story.findFirst({
      where: { id, ...(includeDeleted ? {} : { isDeleted: false }) },
      include: { creatorKid: { select: { parentId: true } } },
    });
  }

  async findStories(params: {
    where: Prisma.StoryWhereInput;
    skip?: number;
    take?: number;
    orderBy?: Prisma.StoryOrderByWithRelationInput[];
    include?: Prisma.StoryInclude;
  }): Promise<StoryWithRelations[]> {
    const { where, skip, take, orderBy, include } = params;
    return this.prisma.story.findMany({
      where,
      skip,
      take,
      orderBy,
      include: include ?? {
        images: true,
        branches: true,
        categories: true,
        themes: true,
        seasons: true,
        questions: { select: { id: true } },
      },
    });
  }

  async countStories(where: Prisma.StoryWhereInput): Promise<number> {
    return this.prisma.story.count({ where });
  }

  async createStory(
    data: Prisma.StoryCreateInput,
    include?: Prisma.StoryInclude,
  ): Promise<StoryWithRelations> {
    return this.prisma.story.create({
      data,
      include: include ?? {
        images: true,
        branches: true,
        categories: true,
        themes: true,
        seasons: true,
        questions: { select: { id: true } },
      },
    });
  }

  async updateStory(
    id: string,
    data: Prisma.StoryUpdateInput,
    include?: Prisma.StoryInclude,
  ): Promise<StoryWithRelations> {
    return this.prisma.story.update({
      where: { id },
      data,
      include: include ?? {
        images: true,
        branches: true,
        categories: true,
        themes: true,
        seasons: true,
        questions: { select: { id: true } },
      },
    });
  }

  async deleteStoryPermanently(id: string): Promise<Story> {
    return this.prisma.story.delete({
      where: { id },
    });
  }

  async softDeleteStory(id: string): Promise<Story> {
    return this.prisma.story.update({
      where: { id },
      data: {
        isDeleted: true,
        deletedAt: new Date(),
      },
    });
  }

  async restoreStory(id: string): Promise<Story> {
    return this.prisma.story.update({
      where: { id },
      data: {
        isDeleted: false,
        deletedAt: null,
      },
    });
  }

  // ==================== Story Image/Branch Operations ====================

  async createStoryImage(
    data: Prisma.StoryImageCreateInput,
  ): Promise<StoryImage> {
    return this.prisma.storyImage.create({ data });
  }

  async createStoryBranch(
    data: Prisma.StoryBranchCreateInput,
  ): Promise<StoryBranch> {
    return this.prisma.storyBranch.create({ data });
  }

  // ==================== Favorite Operations (Kid) ====================

  async createFavorite(kidId: string, storyId: string): Promise<Favorite> {
    return this.prisma.favorite.create({
      data: { kidId, storyId },
    });
  }

  async deleteFavorites(
    kidId: string,
    storyId: string,
  ): Promise<{ count: number }> {
    return this.prisma.favorite.deleteMany({
      where: { kidId, storyId },
    });
  }

  async findFavoritesByKidId(kidId: string): Promise<FavoriteWithStory[]> {
    return this.prisma.favorite.findMany({
      where: { kidId },
      include: { story: true },
    });
  }

  // ==================== Parent Favorite Operations ====================

  async deleteParentFavorites(
    userId: string,
    storyId: string,
  ): Promise<{ count: number }> {
    return this.prisma.parentFavorite.deleteMany({
      where: { userId, storyId },
    });
  }

  // ==================== Story Progress Operations (Kid) ====================

  async findStoryProgress(
    kidId: string,
    storyId: string,
  ): Promise<StoryProgress | null> {
    return this.prisma.storyProgress.findUnique({
      where: { kidId_storyId: { kidId, storyId } },
    });
  }

  async upsertStoryProgress(
    kidId: string,
    storyId: string,
    data: {
      progress: number;
      completed: boolean;
      totalTimeSpent?: number;
    },
  ): Promise<StoryProgress> {
    return this.prisma.storyProgress.upsert({
      where: { kidId_storyId: { kidId, storyId } },
      create: {
        kidId,
        storyId,
        progress: data.progress,
        completed: data.completed,
        totalTimeSpent: data.totalTimeSpent ?? 0,
      },
      update: {
        progress: data.progress,
        completed: data.completed,
        ...(data.totalTimeSpent !== undefined && {
          totalTimeSpent: data.totalTimeSpent,
        }),
        ...(data.completed && { completedAt: new Date() }),
      },
    });
  }

  async findContinueReadingProgress(
    kidId: string,
  ): Promise<StoryProgressWithStory[]> {
    return this.prisma.storyProgress.findMany({
      where: {
        kidId,
        completed: false,
        progress: { gt: 0 },
        isDeleted: false,
        // Hide progress rows whose story has since been unpublished (draft).
        story: { isPublished: true },
      },
      include: { story: true },
      orderBy: { lastAccessed: 'desc' },
    });
  }

  async findCompletedProgress(
    kidId: string,
  ): Promise<StoryProgressWithStory[]> {
    return this.prisma.storyProgress.findMany({
      where: {
        kidId,
        completed: true,
        isDeleted: false,
        story: { isPublished: true },
      },
      include: { story: true },
      orderBy: { lastAccessed: 'desc' },
    });
  }

  async deleteStoryProgress(
    kidId: string,
    storyId: string,
  ): Promise<{ count: number }> {
    return this.prisma.storyProgress.deleteMany({
      where: { kidId, storyId },
    });
  }

  // ==================== User Story Progress Operations ====================

  async findUserStoryProgress(
    userId: string,
    storyId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<UserStoryProgress | null> {
    const client = tx ?? this.prisma;
    return client.userStoryProgress.findUnique({
      where: { userId_storyId: { userId, storyId } },
    });
  }

  async upsertUserStoryProgress(
    userId: string,
    storyId: string,
    data: {
      progress: number;
      completed: boolean;
      totalTimeSpent?: number;
    },
  ): Promise<UserStoryProgress> {
    return this.prisma.userStoryProgress.upsert({
      where: { userId_storyId: { userId, storyId } },
      create: {
        userId,
        storyId,
        progress: data.progress,
        completed: data.completed,
        totalTimeSpent: data.totalTimeSpent ?? 0,
      },
      update: {
        progress: data.progress,
        completed: data.completed,
        ...(data.totalTimeSpent !== undefined && {
          totalTimeSpent: data.totalTimeSpent,
        }),
        ...(data.completed && { completedAt: new Date() }),
      },
    });
  }

  async findUserContinueReadingProgress(
    userId: string,
  ): Promise<UserStoryProgressWithStory[]> {
    return this.prisma.userStoryProgress.findMany({
      where: {
        userId,
        completed: false,
        progress: { gt: 0 },
        isDeleted: false,
        // Hide progress rows whose story has since been unpublished (draft).
        story: { isPublished: true },
      },
      include: { story: true },
      orderBy: { lastAccessed: 'desc' },
    });
  }

  async findUserCompletedProgress(
    userId: string,
  ): Promise<UserStoryProgressWithStory[]> {
    return this.prisma.userStoryProgress.findMany({
      where: {
        userId,
        completed: true,
        isDeleted: false,
        story: { isPublished: true },
      },
      include: { story: true },
      orderBy: { lastAccessed: 'desc' },
    });
  }

  async deleteUserStoryProgress(
    userId: string,
    storyId: string,
  ): Promise<{ count: number }> {
    return this.prisma.userStoryProgress.deleteMany({
      where: { userId, storyId },
    });
  }

  async createUserStoryProgressRecord(
    userId: string,
    storyId: string,
  ): Promise<UserStoryProgress> {
    return this.prisma.userStoryProgress.create({
      data: {
        userId,
        storyId,
        progress: 0,
        completed: false,
        totalTimeSpent: 0,
      },
    });
  }

  // ==================== Story Quota Operations ====================

  async findStoryCreatedByKid(
    storyId: string,
    userId: string,
  ): Promise<{ id: string } | null> {
    return this.prisma.story.findFirst({
      where: {
        id: storyId,
        isDeleted: false,
        creatorKid: { parentId: userId, isDeleted: false },
      },
      select: { id: true },
    });
  }

  async createUserStoryProgressForQuota(
    userId: string,
    storyId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<UserStoryProgress> {
    const client = tx ?? this.prisma;
    return client.userStoryProgress.create({
      data: {
        userId,
        storyId,
        progress: 0,
      },
    });
  }

  async upsertUserUsageForNewStory(
    userId: string,
    currentMonth: string,
    tx?: Prisma.TransactionClient,
  ): Promise<UserUsage> {
    const client = tx ?? this.prisma;
    return client.userUsage.upsert({
      where: { userId },
      create: {
        userId,
        currentMonth,
        uniqueStoriesRead: 1,
        lastBonusGrantedAt: new Date(),
      },
      update: {
        uniqueStoriesRead: { increment: 1 },
      },
    });
  }

  async createInitialUserUsage(
    userId: string,
    currentMonth: string,
    tx?: Prisma.TransactionClient,
  ): Promise<UserUsage> {
    const client = tx ?? this.prisma;
    return client.userUsage.create({
      data: {
        userId,
        currentMonth,
        uniqueStoriesRead: 0,
        bonusStories: 0,
        lastBonusGrantedAt: null,
      },
    });
  }

  // ==================== Daily Challenge Operations ====================

  async createDailyChallengeForDayIfAbsent(
    day: Date,
    data: { storyId: string; wordOfTheDay: string; meaning: string },
  ): Promise<DailyChallenge | null> {
    try {
      return await this.inDailyChallengeDay(day, async (dayRepo) => {
        for (const existing of await dayRepo.findActiveDailyChallengesForDay(
          day,
        )) {
          if (existing.story.isPublished && !existing.story.isDeleted) {
            return null;
          }
          if (!(await dayRepo.retireDailyChallenge(existing.id))) return null;
        }
        return dayRepo.createDailyChallenge(day, data);
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async findDailyChallengesByDate(
    date: Date,
  ): Promise<DailyChallengeWithStory[]> {
    return this.prisma.dailyChallenge.findMany({
      where: {
        challengeDate: { gte: date, lt: new Date(date.getTime() + DAY_MS) },
        isDeleted: false,
        story: { isDeleted: false, isPublished: true },
      },
      include: { story: true },
      orderBy: { id: 'asc' },
    });
  }

  async findDailyChallengeById(id: string): Promise<DailyChallenge | null> {
    return this.prisma.dailyChallenge.findUnique({
      where: { id, isDeleted: false },
    });
  }

  async inDailyChallengeDay<T>(
    day: Date,
    work: (dayRepo: DailyChallengeDay) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.runDailyChallengeDay(day, work);
    } catch (error) {
      if (!isRetryableDayConflict(error)) throw error;
      return this.runDailyChallengeDay(day, work);
    }
  }

  private runDailyChallengeDay<T>(
    day: Date,
    work: (dayRepo: DailyChallengeDay) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`daily-challenge-day:${day.toISOString()}`}))`;
        return work(this.dailyChallengeDay(tx));
      },
      { maxWait: DAY_SECTION_MAX_WAIT_MS, timeout: DAY_SECTION_TIMEOUT_MS },
    );
  }

  private dailyChallengeDay(tx: Prisma.TransactionClient): DailyChallengeDay {
    return {
      findActiveDailyChallengesForDay: (day) =>
        this.activeChallengesForDay(tx, day),
      retireDailyChallenge: (challengeId) =>
        this.retireInTransaction(tx, challengeId),
      revokeOpenAssignmentsOnRetiredChallenges: (day) =>
        this.revokeOpenAssignments(tx, day),
      findDailyChallengeCandidates: () => this.dailyChallengeCandidates(tx),
      findDailyChallengeStoryLastUse: (day) => this.storyLastUse(tx, day),
      createDailyChallenge: (day, data) =>
        tx.dailyChallenge.create({
          data: { ...data, challengeDate: day },
          include: STORY_VISIBILITY,
        }),
    };
  }

  async findActiveDailyChallengesForDay(
    day: Date,
  ): Promise<DailyChallengeWithStoryVisibility[]> {
    return this.activeChallengesForDay(this.prisma, day);
  }

  private activeChallengesForDay(
    client: Prisma.TransactionClient,
    day: Date,
  ): Promise<DailyChallengeWithStoryVisibility[]> {
    return client.dailyChallenge.findMany({
      where: {
        challengeDate: { gte: day, lt: new Date(day.getTime() + DAY_MS) },
        isDeleted: false,
      },
      orderBy: [{ challengeDate: 'asc' }, { id: 'asc' }],
      include: STORY_VISIBILITY,
    });
  }

  async retireDailyChallenge(challengeId: string): Promise<boolean> {
    return this.prisma.$transaction((tx) =>
      this.retireInTransaction(tx, challengeId),
    );
  }

  private async retireInTransaction(
    tx: Prisma.TransactionClient,
    challengeId: string,
  ): Promise<boolean> {
    const [story] = await tx.$queryRaw<
      { isPublished: boolean; isDeleted: boolean }[]
    >`SELECT "isPublished", "isDeleted" FROM stories
      WHERE id = (SELECT "storyId" FROM daily_challenges WHERE id = ${challengeId})
      FOR SHARE`;
    if (!story || (story.isPublished && !story.isDeleted)) return false;
    const [active] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM daily_challenges
      WHERE id = ${challengeId} AND "isDeleted" = false
      FOR UPDATE`;
    if (!active) return false;
    const deletedAt = new Date();
    await tx.dailyChallenge.update({
      where: { id: challengeId },
      data: { isDeleted: true, deletedAt },
    });
    await tx.dailyChallengeAssignment.updateMany({
      where: { challengeId, isDeleted: false, completed: false },
      data: { isDeleted: true, deletedAt },
    });
    return true;
  }

  async revokeOpenAssignmentsOnRetiredChallenges(day: Date): Promise<number> {
    return this.revokeOpenAssignments(this.prisma, day);
  }

  private async revokeOpenAssignments(
    client: Prisma.TransactionClient,
    day: Date,
  ): Promise<number> {
    const retired = await client.dailyChallenge.findMany({
      where: {
        challengeDate: { gte: day, lt: new Date(day.getTime() + DAY_MS) },
        isDeleted: true,
      },
      select: { id: true, deletedAt: true },
    });
    let revoked = 0;
    for (const challenge of retired) {
      const { count } = await client.dailyChallengeAssignment.updateMany({
        where: {
          challengeId: challenge.id,
          isDeleted: false,
          completed: false,
        },
        data: { isDeleted: true, deletedAt: challenge.deletedAt },
      });
      revoked += count;
    }
    return revoked;
  }

  async findDailyChallengeCandidates(): Promise<DailyChallengeCandidate[]> {
    return this.dailyChallengeCandidates(this.prisma);
  }

  private dailyChallengeCandidates(
    client: Prisma.TransactionClient,
  ): Promise<DailyChallengeCandidate[]> {
    return client.story.findMany({
      where: { isDeleted: false, isPublished: true },
      select: {
        id: true,
        title: true,
        description: true,
        ageMin: true,
        ageMax: true,
      },
    });
  }

  async findDailyChallengeStoryLastUse(
    day: Date,
  ): Promise<{ storyId: string; lastUsedAt: Date }[]> {
    return this.storyLastUse(this.prisma, day);
  }

  private async storyLastUse(
    client: Prisma.TransactionClient,
    day: Date,
  ): Promise<{ storyId: string; lastUsedAt: Date }[]> {
    const rows = await client.dailyChallenge.groupBy({
      by: ['storyId'],
      where: { challengeDate: { lt: new Date(day.getTime() + DAY_MS) } },
      _max: { challengeDate: true },
    });
    return rows.flatMap((row) =>
      row._max.challengeDate
        ? [{ storyId: row.storyId, lastUsedAt: row._max.challengeDate }]
        : [],
    );
  }

  async findOrCreateDailyChallengeForDay(
    day: Date,
    data: { storyId: string; wordOfTheDay: string; meaning: string },
  ): Promise<DailyChallengeWithStoryVisibility> {
    return this.inDailyChallengeDay(
      day,
      async (dayRepo) =>
        (await dayRepo.findActiveDailyChallengesForDay(day))[0] ??
        dayRepo.createDailyChallenge(day, data),
    );
  }

  // ==================== Daily Challenge Assignment Operations ====================

  async findOrCreateDailyChallengeAssignment(
    kidId: string,
    challengeId: string,
  ): Promise<{
    assignment: DailyChallengeAssignment;
    created: boolean;
  } | null> {
    return this.prisma.$transaction(async (tx) => {
      const [challenge] = await tx.$queryRaw<{ isDeleted: boolean }[]>`
        SELECT "isDeleted" FROM "daily_challenges" WHERE "id" = ${challengeId} FOR SHARE`;
      if (!challenge || challenge.isDeleted) return null;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`daily-challenge-assignment:${kidId}:${challengeId}`}))`;
      const existing = await tx.dailyChallengeAssignment.findFirst({
        where: { kidId, challengeId, isDeleted: false },
        orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
      });
      if (existing) return { assignment: existing, created: false };
      const assignment = await tx.dailyChallengeAssignment.create({
        data: { kidId, challengeId },
      });
      return { assignment, created: true };
    });
  }

  async findKidIdsAssignedToChallenge(challengeId: string): Promise<string[]> {
    const rows = await this.prisma.dailyChallengeAssignment.findMany({
      where: { challengeId, isDeleted: false },
      select: { kidId: true },
    });
    return rows.map((row) => row.kidId);
  }

  async updateDailyChallengeAssignment(
    id: string,
    data: Partial<{ completed: boolean; completedAt: Date }>,
  ): Promise<DailyChallengeAssignment> {
    return this.prisma.dailyChallengeAssignment.update({
      where: { id, ...liveDailyChallengeAssignment },
      data,
    });
  }

  async findDailyChallengeAssignmentById(
    id: string,
  ): Promise<DailyChallengeAssignment | null> {
    return this.prisma.dailyChallengeAssignment.findFirst({
      where: { id, ...liveDailyChallengeAssignment },
    });
  }

  async findDailyChallengeAssignmentsForKid(
    kidId: string,
  ): Promise<DailyChallengeAssignment[]> {
    return this.prisma.dailyChallengeAssignment.findMany({
      where: { kidId, ...liveDailyChallengeAssignment },
      orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
    });
  }

  async findTodaysDailyChallengeAssignment(
    kidId: string,
    today: Date,
    tomorrow: Date,
  ): Promise<DailyChallengeAssignmentWithChallenge | null> {
    return this.prisma.dailyChallengeAssignment.findFirst({
      where: {
        kidId,
        isDeleted: false,
        challenge: {
          challengeDate: {
            gte: today,
            lt: tomorrow,
          },
          isDeleted: false,
          story: { isDeleted: false, isPublished: true },
        },
      },
      include: {
        challenge: {
          include: { story: true },
        },
      },
      orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }],
    });
  }

  async findWeeklyDailyChallengeAssignments(
    kidId: string,
    weekStart: Date,
    weekEnd: Date,
  ): Promise<DailyChallengeAssignmentWithChallenge[]> {
    return this.prisma.dailyChallengeAssignment.findMany({
      where: {
        kidId,
        isDeleted: false,
        challenge: {
          challengeDate: {
            gte: weekStart,
            lt: weekEnd,
          },
          isDeleted: false,
          story: { isDeleted: false, isPublished: true },
        },
      },
      include: {
        challenge: {
          include: { story: true },
        },
      },
      orderBy: {
        assignedAt: 'asc',
      },
    });
  }

  // ==================== Story Path Operations ====================

  async createStoryPath(kidId: string, storyId: string): Promise<StoryPath> {
    return this.prisma.storyPath.create({
      data: {
        kidId,
        storyId,
        path: JSON.stringify([]),
      },
    });
  }

  async updateStoryPath(
    id: string,
    data: Partial<{ path: string; completedAt: Date | null }>,
  ): Promise<StoryPath> {
    return this.prisma.storyPath.update({
      where: { id },
      data,
    });
  }

  async findStoryPathById(id: string): Promise<StoryPath | null> {
    return this.prisma.storyPath.findUnique({
      where: { id },
    });
  }

  async findStoryPathsByKidId(kidId: string): Promise<StoryPath[]> {
    return this.prisma.storyPath.findMany({
      where: { kidId },
    });
  }

  // ==================== Category/Theme/Season Operations ====================

  async findAllCategories(): Promise<CategoryWithCount[]> {
    return this.prisma.category.findMany({
      include: {
        _count: {
          select: { stories: true },
        },
      },
    });
  }

  async findCategoriesByIds(ids: string[]): Promise<Category[]> {
    return this.prisma.category.findMany({
      where: { id: { in: ids } },
    });
  }

  async findAllThemes(): Promise<Theme[]> {
    return this.prisma.theme.findMany();
  }

  async findThemesByIds(ids: string[]): Promise<Theme[]> {
    return this.prisma.theme.findMany({
      where: { id: { in: ids } },
    });
  }

  async findAllSeasons(): Promise<Season[]> {
    return this.prisma.season.findMany();
  }

  async findSeasonsByIds(ids: string[]): Promise<Season[]> {
    return this.prisma.season.findMany({
      where: { id: { in: ids } },
    });
  }

  // ==================== Download Operations ====================

  async findDownloadsByKidId(
    kidId: string,
  ): Promise<DownloadedStoryWithStory[]> {
    return this.prisma.downloadedStory.findMany({
      where: { kidId },
      include: { story: true },
    });
  }

  async upsertDownload(
    kidId: string,
    storyId: string,
  ): Promise<DownloadedStory> {
    return this.prisma.downloadedStory.upsert({
      where: { kidId_storyId: { kidId, storyId } },
      create: { kidId, storyId },
      update: { downloadedAt: new Date() },
    });
  }

  async deleteDownload(
    kidId: string,
    storyId: string,
  ): Promise<DownloadedStory | null> {
    try {
      return await this.prisma.downloadedStory.delete({
        where: { kidId_storyId: { kidId, storyId } },
      });
    } catch {
      return null;
    }
  }

  async deleteDownloads(
    kidId: string,
    storyId: string,
  ): Promise<{ count: number }> {
    return this.prisma.downloadedStory.deleteMany({
      where: { kidId, storyId },
    });
  }

  // ==================== Restriction Operations ====================

  async upsertRestrictedStory(
    kidId: string,
    storyId: string,
    userId: string,
    reason?: string,
  ): Promise<RestrictedStory> {
    return this.prisma.restrictedStory.upsert({
      where: { kidId_storyId: { kidId, storyId } },
      create: {
        kidId,
        storyId,
        userId,
        reason,
      },
      update: {
        userId,
        reason,
      },
    });
  }

  async findRestrictedStory(
    kidId: string,
    storyId: string,
  ): Promise<RestrictedStory | null> {
    return this.prisma.restrictedStory.findUnique({
      where: { kidId_storyId: { kidId, storyId } },
    });
  }

  async deleteRestrictedStory(
    kidId: string,
    storyId: string,
  ): Promise<RestrictedStory> {
    return this.prisma.restrictedStory.delete({
      where: { kidId_storyId: { kidId, storyId } },
    });
  }

  async findRestrictedStoriesByKidId(
    kidId: string,
  ): Promise<RestrictedStoryWithStory[]> {
    return this.prisma.restrictedStory.findMany({
      where: { kidId },
      include: { story: true },
    });
  }

  // ==================== Parent Recommendation Operations ====================

  async findParentRecommendation(
    userId: string,
    kidId: string,
    storyId: string,
  ): Promise<ParentRecommendation | null> {
    return this.prisma.parentRecommendation.findFirst({
      where: {
        userId,
        kidId,
        storyId,
        isDeleted: false,
      },
    });
  }

  async findParentRecommendationById(
    id: string,
  ): Promise<ParentRecommendation | null> {
    return this.prisma.parentRecommendation.findUnique({
      where: { id },
    });
  }

  async createParentRecommendation(
    userId: string,
    kidId: string,
    storyId: string,
    message?: string,
  ): Promise<ParentRecommendationWithRelations> {
    return this.prisma.parentRecommendation.create({
      data: {
        userId,
        kidId,
        storyId,
        message,
      },
      include: {
        story: true,
        user: { select: { id: true, name: true, email: true } },
        kid: { select: { id: true, name: true } },
      },
    });
  }

  async updateParentRecommendation(
    id: string,
    data: Partial<{
      isDeleted: boolean;
      deletedAt: Date | null;
      message: string | null;
    }>,
  ): Promise<ParentRecommendationWithRelations> {
    return this.prisma.parentRecommendation.update({
      where: { id },
      data,
      include: {
        story: true,
        user: { select: { id: true, name: true, email: true } },
        kid: { select: { id: true, name: true } },
      },
    });
  }

  async deleteParentRecommendation(id: string): Promise<ParentRecommendation> {
    return this.prisma.parentRecommendation.delete({
      where: { id },
    });
  }

  async findParentRecommendationsByKidId(
    kidId: string,
  ): Promise<ParentRecommendationWithRelations[]> {
    return this.prisma.parentRecommendation.findMany({
      where: {
        kidId,
        isDeleted: false,
      },
      include: {
        story: true,
        user: { select: { id: true, name: true, email: true } },
        kid: { select: { id: true, name: true } },
      },
      orderBy: { recommendedAt: 'desc' },
    });
  }

  async countParentRecommendationsByKidId(kidId: string): Promise<number> {
    return this.prisma.parentRecommendation.count({
      where: {
        kidId,
        isDeleted: false,
      },
    });
  }

  async groupParentRecommendationsByStory(
    limit: number,
  ): Promise<{ storyId: string; _count: { storyId: number } }[]> {
    const result = await this.prisma.parentRecommendation.groupBy({
      by: ['storyId'],
      _count: { storyId: true },
      where: { isDeleted: false },
      orderBy: { _count: { storyId: 'desc' } },
      take: limit,
    });
    return result;
  }

  // ==================== Usage Tracking Operations ====================

  async findUserUsage(
    userId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<UserUsage | null> {
    const client = tx ?? this.prisma;
    return client.userUsage.findUnique({
      where: { userId },
    });
  }

  async createUserUsage(data: Prisma.UserUsageCreateInput): Promise<UserUsage> {
    return this.prisma.userUsage.create({ data });
  }

  async updateUserUsage(
    userId: string,
    data: Prisma.UserUsageUpdateInput,
    tx?: Prisma.TransactionClient,
  ): Promise<UserUsage> {
    const client = tx ?? this.prisma;
    return client.userUsage.update({
      where: { userId },
      data,
    });
  }

  async upsertUserUsage(
    userId: string,
    createData: Omit<Prisma.UserUsageCreateInput, 'user'>,
    updateData: Prisma.UserUsageUpdateInput,
  ): Promise<UserUsage> {
    return this.prisma.userUsage.upsert({
      where: { userId },
      create: {
        ...createData,
        user: { connect: { id: userId } },
      },
      update: updateData,
    });
  }

  // ==================== Kid Operations ====================

  async findKidById(id: string, includeDeleted = false): Promise<Kid | null> {
    return this.prisma.kid.findFirst({
      where: {
        id,
        ...(includeDeleted ? {} : { isDeleted: false }),
      },
    });
  }

  async findKidByIdAndParent(
    kidId: string,
    parentId: string,
  ): Promise<Kid | null> {
    return this.prisma.kid.findFirst({
      where: {
        id: kidId,
        parentId,
        isDeleted: false,
      },
    });
  }

  async findKidByIdWithPreferences(
    id: string,
  ): Promise<KidWithPreferences | null> {
    return this.prisma.kid.findFirst({
      where: { id, isDeleted: false },
      include: {
        preferredCategories: true,
        parentRecommendations: { select: { storyId: true } },
        restrictedStories: { select: { storyId: true } },
        preferredVoice: true,
      },
    });
  }

  async findAllKids(): Promise<Kid[]> {
    return this.prisma.kid.findMany({
      where: { isDeleted: false },
    });
  }

  async updateKidReadingLevel(kidId: string, newLevel: number): Promise<Kid> {
    return this.prisma.kid.update({
      where: { id: kidId },
      data: { currentReadingLevel: newLevel },
    });
  }

  // ==================== User Operations ====================

  async findUserById(id: string, includeDeleted = false): Promise<User | null> {
    return this.prisma.user.findFirst({
      where: {
        id,
        ...(includeDeleted ? {} : { isDeleted: false }),
      },
    });
  }

  async findUserByIdWithPreferences(
    id: string,
  ): Promise<UserWithPreferences | null> {
    return this.prisma.user.findFirst({
      where: { id, isDeleted: false },
      include: {
        preferredCategories: true,
      },
    });
  }

  // ==================== Voice Operations ====================

  async findVoiceById(id: string): Promise<Voice | null> {
    return this.prisma.voice.findUnique({
      where: { id },
    });
  }

  // ==================== Transaction Support ====================

  async executeTransaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(fn);
  }

  // ==================== Raw Query Operations ====================

  async getRandomStoryIds(limit: number, offset = 0): Promise<string[]> {
    const result = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Story"
      WHERE "isDeleted" = false
      ORDER BY RANDOM()
      LIMIT ${limit}
      OFFSET ${offset}
    `;
    return result.map((r) => r.id);
  }

  // ==================== Generic Story Delegate Passthroughs ====================

  async findManyStoriesRaw<T extends Prisma.StoryFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.StoryFindManyArgs>,
  ): Promise<Prisma.StoryGetPayload<T>[]> {
    return this.prisma.story.findMany(args);
  }

  async findUniqueStoryRaw<T extends Prisma.StoryFindUniqueArgs>(
    args: Prisma.SelectSubset<T, Prisma.StoryFindUniqueArgs>,
  ): Promise<Prisma.StoryGetPayload<T> | null> {
    return this.prisma.story.findUnique(args);
  }

  async createStoryRaw<T extends Prisma.StoryCreateArgs>(
    args: Prisma.SelectSubset<T, Prisma.StoryCreateArgs>,
  ): Promise<Prisma.StoryGetPayload<T>> {
    return this.prisma.story.create(args);
  }

  async updateStoryRaw<T extends Prisma.StoryUpdateArgs>(
    args: Prisma.SelectSubset<T, Prisma.StoryUpdateArgs>,
  ): Promise<Prisma.StoryGetPayload<T>> {
    return this.prisma.story.update(args);
  }

  async deleteStoryRaw<T extends Prisma.StoryDeleteArgs>(
    args: Prisma.SelectSubset<T, Prisma.StoryDeleteArgs>,
  ): Promise<Prisma.StoryGetPayload<T>> {
    return this.prisma.story.delete(args);
  }

  async countStoriesRaw(where: Prisma.StoryWhereInput): Promise<number> {
    return this.prisma.story.count({ where });
  }

  async findUniqueKidRaw<T extends Prisma.KidFindUniqueArgs>(
    args: Prisma.SelectSubset<T, Prisma.KidFindUniqueArgs>,
  ): Promise<Prisma.KidGetPayload<T> | null> {
    return this.prisma.kid.findUnique(args);
  }

  async findUniqueUserRaw<T extends Prisma.UserFindUniqueArgs>(
    args: Prisma.SelectSubset<T, Prisma.UserFindUniqueArgs>,
  ): Promise<Prisma.UserGetPayload<T> | null> {
    return this.prisma.user.findUnique(args);
  }

  async findManySeasonsRaw<T extends Prisma.SeasonFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.SeasonFindManyArgs>,
  ): Promise<Prisma.SeasonGetPayload<T>[]> {
    return this.prisma.season.findMany(args);
  }

  async findManyThemesRaw<T extends Prisma.ThemeFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.ThemeFindManyArgs>,
  ): Promise<Prisma.ThemeGetPayload<T>[]> {
    return this.prisma.theme.findMany(args);
  }

  async findManyCategoriesRaw<T extends Prisma.CategoryFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.CategoryFindManyArgs>,
  ): Promise<Prisma.CategoryGetPayload<T>[]> {
    return this.prisma.category.findMany(args);
  }

  async findManyUserStoryProgressRaw<
    T extends Prisma.UserStoryProgressFindManyArgs,
  >(
    args: Prisma.SelectSubset<T, Prisma.UserStoryProgressFindManyArgs>,
  ): Promise<Prisma.UserStoryProgressGetPayload<T>[]> {
    return this.prisma.userStoryProgress.findMany(args);
  }

  async findFirstUserStoryProgressRaw<
    T extends Prisma.UserStoryProgressFindFirstArgs,
  >(
    args: Prisma.SelectSubset<T, Prisma.UserStoryProgressFindFirstArgs>,
  ): Promise<Prisma.UserStoryProgressGetPayload<T> | null> {
    return this.prisma.userStoryProgress.findFirst(args);
  }

  async removeFromLibraryTransaction(
    kidId: string,
    storyId: string,
  ): Promise<Prisma.BatchPayload[]> {
    return this.prisma.$transaction([
      this.prisma.favorite.deleteMany({ where: { kidId, storyId } }),
      this.prisma.downloadedStory.deleteMany({ where: { kidId, storyId } }),
      this.prisma.storyProgress.deleteMany({ where: { kidId, storyId } }),
    ]);
  }

  async getRandomStoryIdsFromStories(limit: number): Promise<string[]> {
    const randomIds = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "stories"
      WHERE "isDeleted" = false AND "isPublished" = true
      ORDER BY RANDOM()
      LIMIT ${limit}
    `;

    return randomIds.map((r) => r.id);
  }

  async getDeterministicStoryIdsFromStories(
    limit: number,
    offset = 0,
  ): Promise<string[]> {
    const ids = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "stories"
      WHERE "isDeleted" = false AND "isPublished" = true
      ORDER BY "createdAt" DESC, id ASC
      LIMIT ${limit}
      OFFSET ${offset}
    `;

    return ids.map((r) => r.id);
  }
}
