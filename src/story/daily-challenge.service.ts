import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { STORY_REPOSITORY, IStoryRepository } from './repositories';
import {
  DailyChallengeDto,
  AssignDailyChallengeDto,
  CompleteDailyChallengeDto,
  DailyChallengeAssignmentDto,
} from './dto/story.dto';
import { DailyChallengeAssignment, DailyChallenge } from '@prisma/client';
import {
  DailyChallengeCandidate,
  DailyChallengeWithStoryVisibility,
} from './repositories/story.repository.interface';
import Redis from 'ioredis';
import { NOTIFICATION_REDIS } from '@/notification/notification-redis.provider';
import { CRON_LOCK_DEADLINE_MS, runExclusive } from '@/notification/cron-lock';

const DAILY_CHALLENGE_JOB = 'dailyChallengeAssignment';
export const DAILY_CHALLENGE_NO_REPEAT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const startOfUtcDay = (date: Date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );

const isVisible = (challenge: DailyChallengeWithStoryVisibility) =>
  challenge.story.isPublished && !challenge.story.isDeleted;

const ageSpan = (story: DailyChallengeCandidate) => story.ageMax - story.ageMin;

const youngestBand = (stories: DailyChallengeCandidate[]) => {
  const youngest = Math.min(...stories.map((story) => story.ageMin));
  return stories.filter((story) => story.ageMin === youngest);
};

const widest = (stories: DailyChallengeCandidate[]) => {
  const span = Math.max(...stories.map(ageSpan));
  return stories.filter((story) => ageSpan(story) === span);
};

const pickStory = (
  candidates: DailyChallengeCandidate[],
  lastUse: { storyId: string; lastUsedAt: Date }[],
  day: Date,
): DailyChallengeCandidate | null => {
  if (candidates.length === 0) return null;
  const lastUsedAt = new Map(lastUse.map((u) => [u.storyId, u.lastUsedAt]));
  const usedAt = (story: DailyChallengeCandidate) =>
    lastUsedAt.get(story.id)?.getTime() ?? 0;
  const windowStart = day.getTime() - DAILY_CHALLENGE_NO_REPEAT_DAYS * DAY_MS;
  const fresh = candidates.filter((story) => usedAt(story) <= windowStart);
  const band = youngestBand(fresh.length > 0 ? fresh : candidates);
  const oldestUse = Math.min(...band.map(usedAt));
  const pool = widest(
    fresh.length > 0
      ? band
      : band.filter((story) => usedAt(story) === oldestUse),
  );
  return pool[Math.floor(Math.random() * pool.length)];
};

@Injectable()
export class DailyChallengeService {
  private readonly logger = new Logger(DailyChallengeService.name);

  constructor(
    @Inject(STORY_REPOSITORY)
    private readonly storyRepository: IStoryRepository,
    @Inject(NOTIFICATION_REDIS) private readonly redis: Redis,
  ) {}

  // =====================
  // DAILY CHALLENGE CRUD
  // =====================

  async setDailyChallenge(dto: DailyChallengeDto) {
    const story = await this.storyRepository.findStoryById(dto.storyId);
    if (!story || !story.isPublished) {
      throw new NotFoundException('Story not found');
    }
    const day = startOfUtcDay(dto.challengeDate);
    const created = await this.storyRepository.withDayRunLock(day, () =>
      this.storyRepository.createDailyChallengeForDayIfAbsent(day, {
        storyId: dto.storyId,
        wordOfTheDay: dto.wordOfTheDay,
        meaning: dto.meaning,
      }),
    );
    if (!created) {
      throw new ConflictException(
        'A daily challenge already exists for this date',
      );
    }
    return created;
  }

  async getDailyChallenge(date: string) {
    return await this.storyRepository.findDailyChallengesByDate(
      startOfUtcDay(new Date(date)),
    );
  }

  // =====================
  // ASSIGNMENT MANAGEMENT
  // =====================

  private toDailyChallengeAssignmentDto(
    assignment: DailyChallengeAssignment,
  ): DailyChallengeAssignmentDto {
    return {
      id: assignment.id,
      kidId: assignment.kidId,
      challengeId: assignment.challengeId,
      completed: assignment.completed,
      completedAt: assignment.completedAt ?? undefined,
      assignedAt: assignment.assignedAt,
    };
  }

  async assignDailyChallenge(
    dto: AssignDailyChallengeDto,
  ): Promise<DailyChallengeAssignmentDto> {
    const kid = await this.storyRepository.findKidById(dto.kidId);
    if (!kid) throw new NotFoundException('Kid not found');
    const challenge = await this.storyRepository.findDailyChallengeById(
      dto.challengeId,
    );
    if (!challenge) throw new NotFoundException('Daily challenge not found');
    const story = await this.storyRepository.findStoryById(challenge.storyId);
    if (!story || !story.isPublished) {
      throw new NotFoundException('Daily challenge not found');
    }

    const result =
      await this.storyRepository.findOrCreateDailyChallengeAssignment(
        dto.kidId,
        dto.challengeId,
      );
    if (!result) throw new NotFoundException('Daily challenge not found');
    return this.toDailyChallengeAssignmentDto(result.assignment);
  }

  async completeDailyChallenge(
    dto: CompleteDailyChallengeDto,
  ): Promise<DailyChallengeAssignmentDto> {
    const assignment =
      await this.storyRepository.updateDailyChallengeAssignment(
        dto.assignmentId,
        { completed: true, completedAt: new Date() },
      );
    return this.toDailyChallengeAssignmentDto(assignment);
  }

  async getAssignmentsForKid(
    kidId: string,
  ): Promise<DailyChallengeAssignmentDto[]> {
    const kid = await this.storyRepository.findKidById(kidId);
    if (!kid) throw new NotFoundException('Kid not found');
    const assignments =
      await this.storyRepository.findDailyChallengeAssignmentsForKid(kidId);
    return assignments.map((a: DailyChallengeAssignment) =>
      this.toDailyChallengeAssignmentDto(a),
    );
  }

  async getAssignmentById(
    id: string,
  ): Promise<DailyChallengeAssignmentDto | null> {
    const assignment =
      await this.storyRepository.findDailyChallengeAssignmentById(id);
    return assignment ? this.toDailyChallengeAssignmentDto(assignment) : null;
  }

  // =====================
  // AUTOMATED ASSIGNMENT
  // =====================

  async assignDailyChallengeToAllKids() {
    const today = startOfUtcDay(new Date());
    return this.storyRepository.withDayRunLock(today, () =>
      this.assignDayToAllKids(today),
    );
  }

  private async assignDayToAllKids(today: Date) {
    const challenge =
      (await this.findVisibleChallengeForDay(today)) ??
      (await this.createChallengeForDay(today));
    await this.storyRepository.revokeOpenAssignmentsOnRetiredChallenges();
    const kids = await this.storyRepository.findAllKids();
    if (!challenge) {
      if (kids.length > 0) {
        this.logger.error(
          `No daily challenge for ${today.toISOString()}: ${kids.length} kids not assigned`,
        );
      }
      return { assigned: 0, failed: kids.length };
    }

    const assignedKidIds =
      await this.storyRepository.findKidIdsAssignedToChallenge(challenge.id);
    const alreadyAssigned = new Set(assignedKidIds);

    let totalAssigned = 0;
    let failed = 0;

    for (const kid of kids) {
      if (alreadyAssigned.has(kid.id)) continue;
      try {
        const result =
          await this.storyRepository.findOrCreateDailyChallengeAssignment(
            kid.id,
            challenge.id,
          );
        if (!result) {
          failed++;
          this.logger.warn(
            `Daily challenge ${challenge.id} was retired before kid ${kid.id.substring(0, 8)} was assigned`,
          );
        } else if (result.created) {
          totalAssigned++;
        }
      } catch (error) {
        failed++;
        this.logger.error(
          `Daily challenge assignment failed for kid ${kid.id.substring(0, 8)}: ${
            (error as Error).message
          }`,
        );
      }
    }

    this.logger.log(
      `Daily challenge ${challenge.id} (story ${challenge.storyId}) for ${today.toISOString()}: ${totalAssigned} new assignments, ${failed} failed`,
    );
    return { assigned: totalAssigned, failed };
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, {
    name: DAILY_CHALLENGE_JOB,
    timeZone: 'UTC',
  })
  async handleDailyChallengeAssignment() {
    await runExclusive(
      this.redis,
      this.logger,
      DAILY_CHALLENGE_JOB,
      async () => {
        await this.assignDailyChallengeToAllKids();
      },
      CRON_LOCK_DEADLINE_MS,
      'run',
    );
  }

  private async findVisibleChallengeForDay(
    day: Date,
  ): Promise<DailyChallenge | null> {
    const active =
      await this.storyRepository.findActiveDailyChallengesForDay(day);
    let visible: DailyChallenge | null = null;
    for (const challenge of active) {
      if (isVisible(challenge)) {
        visible ??= challenge;
      } else {
        await this.retire(challenge);
      }
    }
    return visible;
  }

  private async retire(challenge: DailyChallengeWithStoryVisibility) {
    this.logger.warn(
      `Retiring daily challenge ${challenge.id}: story ${challenge.storyId} is no longer published`,
    );
    await this.storyRepository.retireDailyChallenge(challenge.id);
  }

  private async createChallengeForDay(
    day: Date,
  ): Promise<DailyChallenge | null> {
    const [candidates, lastUse] = await Promise.all([
      this.storyRepository.findDailyChallengeCandidates(),
      this.storyRepository.findDailyChallengeStoryLastUse(day),
    ]);
    const story = pickStory(candidates, lastUse, day);
    if (!story) {
      this.logger.warn(
        `No published story available for the daily challenge on ${day.toISOString()}`,
      );
      return null;
    }

    const description = story.description ?? '';
    const challenge =
      await this.storyRepository.findOrCreateDailyChallengeForDay(day, {
        storyId: story.id,
        wordOfTheDay: story.title,
        meaning: description
          ? description.split('. ')[0] + (description.includes('.') ? '.' : '')
          : '',
      });
    if (isVisible(challenge)) return challenge;
    await this.retire(challenge);
    return null;
  }

  // =====================
  // QUERIES
  // =====================

  async getTodaysDailyChallengeAssignment(kidId: string) {
    const kid = await this.storyRepository.findKidById(kidId);
    if (!kid) throw new NotFoundException('Kid not found');

    const today = startOfUtcDay(new Date());
    const tomorrow = new Date(today.getTime() + DAY_MS);

    const assignment =
      await this.storyRepository.findTodaysDailyChallengeAssignment(
        kidId,
        today,
        tomorrow,
      );

    if (!assignment)
      throw new NotFoundException(
        'No daily challenge assignment found for today',
      );

    return assignment;
  }

  async getWeeklyDailyChallengeAssignments(kidId: string, weekStart: Date) {
    const kid = await this.storyRepository.findKidById(kidId);
    if (!kid) throw new NotFoundException('Kid not found');

    const weekEnd = new Date(weekStart.getTime() + 7 * DAY_MS);

    const assignments =
      await this.storyRepository.findWeeklyDailyChallengeAssignments(
        kidId,
        weekStart,
        weekEnd,
      );

    return assignments;
  }
}
