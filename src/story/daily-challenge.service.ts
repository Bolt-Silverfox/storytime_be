import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { STORY_REPOSITORY, IStoryRepository } from './repositories';
import {
  DailyChallengeDto,
  AssignDailyChallengeDto,
  CompleteDailyChallengeDto,
  DailyChallengeAssignmentDto,
} from './dto/story.dto';
import {
  DailyChallengeAssignment,
  DailyChallenge,
  Kid,
  Story,
} from '@prisma/client';
import Redis from 'ioredis';
import { NOTIFICATION_REDIS } from '@/notification/notification-redis.provider';
import { runExclusive } from '@/notification/cron-lock';

const DAILY_CHALLENGE_JOB = 'dailyChallengeAssignment';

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
    return await this.storyRepository.createDailyChallenge({
      story: { connect: { id: dto.storyId } },
      challengeDate: dto.challengeDate,
      wordOfTheDay: dto.wordOfTheDay,
      meaning: dto.meaning,
    });
  }

  async getDailyChallenge(date: string) {
    return await this.storyRepository.findDailyChallengesByDate(new Date(date));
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

    const { assignment } =
      await this.storyRepository.findOrCreateDailyChallengeAssignment(
        dto.kidId,
        dto.challengeId,
      );
    return this.toDailyChallengeAssignmentDto(assignment);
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
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Batch fetch all required data upfront
    const [kids, allStories, allPastAssignments] = await Promise.all([
      this.storyRepository.findAllKids(),
      this.storyRepository.findStories({
        where: { isDeleted: false, isPublished: true },
      }),
      this.storyRepository.findAllDailyChallengeAssignments(),
    ]);

    let totalAssigned = 0;
    let failed = 0;

    for (const kid of kids) {
      try {
        if (
          await this.assignToKid(kid, allStories, allPastAssignments, today)
        ) {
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
      `Daily challenge assignment complete. Total assignments: ${totalAssigned}, failed: ${failed}`,
    );
    return { assigned: totalAssigned, failed };
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, {
    name: DAILY_CHALLENGE_JOB,
  })
  async handleDailyChallengeAssignment() {
    await runExclusive(
      this.redis,
      this.logger,
      DAILY_CHALLENGE_JOB,
      async () => {
        await this.assignDailyChallengeToAllKids();
      },
    );
  }

  private async assignToKid(
    kid: Kid,
    allStories: Story[],
    allPastAssignments: (DailyChallengeAssignment & {
      challenge: DailyChallenge;
    })[],
    today: Date,
  ): Promise<boolean> {
    let kidAge = 0;
    if (kid.ageRange) {
      const match = kid.ageRange.match(/(\d+)/);
      if (match) kidAge = parseInt(match[1], 10);
    }

    const stories = allStories.filter(
      (s) =>
        (s.ageMin === null || s.ageMin <= kidAge) &&
        (s.ageMax === null || s.ageMax >= kidAge),
    );

    if (stories.length === 0) return false;

    const usedStoryIds = new Set(
      allPastAssignments
        .filter((a) => a.kidId === kid.id)
        .map((a) => a.challenge.storyId),
    );

    const availableStories = stories.filter((s) => !usedStoryIds.has(s.id));
    const storyPool = availableStories.length > 0 ? availableStories : stories;
    const story = storyPool[Math.floor(Math.random() * storyPool.length)];

    const wordOfTheDay = story.title;
    const description = story.description ?? '';
    const meaning = description
      ? description.split('. ')[0] + (description.includes('.') ? '.' : '')
      : '';

    const challenge = await this.storyRepository.findOrCreateDailyChallenge(
      story.id,
      today,
      { wordOfTheDay, meaning },
    );

    const alreadyAssigned = allPastAssignments.some(
      (a) => a.kidId === kid.id && a.challengeId === challenge.id,
    );
    if (alreadyAssigned) return false;

    const { created } =
      await this.storyRepository.findOrCreateDailyChallengeAssignment(
        kid.id,
        challenge.id,
      );
    if (!created) return false;

    this.logger.log(
      `Assigned story ${story.id} to kid ${kid.id.substring(0, 8)} for daily challenge.`,
    );
    return true;
  }

  // =====================
  // QUERIES
  // =====================

  async getTodaysDailyChallengeAssignment(kidId: string) {
    const kid = await this.storyRepository.findKidById(kidId);
    if (!kid) throw new NotFoundException('Kid not found');

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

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

    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 7);

    const assignments =
      await this.storyRepository.findWeeklyDailyChallengeAssignments(
        kidId,
        weekStart,
        weekEnd,
      );

    return assignments;
  }
}
