import {
  BadRequestException,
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
import { DailyChallenge, DailyChallengeAssignment } from '@prisma/client';
import {
  DAY_MS,
  DailyChallengeDay,
  isGeneratedStory,
} from './repositories/daily-challenge-day';

const startOfUtcDay = (date: Date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );

const firstSentence = (text: string) => {
  const [first, ...rest] = text.split('. ');
  return rest.length > 0 ? `${first}.` : first;
};

const rejectGeneratedStory = (
  story: Parameters<typeof isGeneratedStory>[0],
) => {
  if (isGeneratedStory(story)) {
    throw new BadRequestException(
      'A generated story cannot be the daily challenge',
    );
  }
};

@Injectable()
export class DailyChallengeService {
  private readonly logger = new Logger(DailyChallengeService.name);

  constructor(
    @Inject(STORY_REPOSITORY)
    private readonly storyRepository: IStoryRepository,
  ) {}

  // =====================
  // DAILY CHALLENGE CRUD
  // =====================

  async setDailyChallenge(dto: DailyChallengeDto) {
    const story = await this.storyRepository.findStoryById(dto.storyId);
    if (!story || !story.isPublished) {
      throw new NotFoundException('Story not found');
    }
    rejectGeneratedStory(story);
    return await this.storyRepository.inDailyChallengeDay(
      startOfUtcDay(dto.challengeDate),
      async (day) => {
        if ((await day.findActiveChallenges()).length > 0) {
          throw new ConflictException(
            'A daily challenge already exists for this date',
          );
        }
        return day.createChallenge({
          storyId: dto.storyId,
          challengeDate: dto.challengeDate,
          wordOfTheDay: dto.wordOfTheDay,
          meaning: dto.meaning,
        });
      },
    );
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
    rejectGeneratedStory(story);

    const assignment =
      await this.storyRepository.createDailyChallengeAssignment(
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
    const today = startOfUtcDay(new Date());
    const outcome = await this.storyRepository.inDailyChallengeDay(
      today,
      async (day) => {
        const challenge = await this.findOrCreateChallenge(day, today);
        const assigned = challenge
          ? await day.assignToKidsWithoutVisibleChallenge(challenge.id)
          : 0;
        const failed = await day.countKidsWithoutVisibleChallenge();
        return { assigned, failed };
      },
    );
    this.logger.log(
      `Daily challenge for ${today.toISOString()}: ${outcome.assigned} new assignments, ${outcome.failed} kids without one`,
    );
    return outcome;
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, { timeZone: 'UTC' })
  async handleDailyChallengeAssignment() {
    try {
      const { failed } = await this.assignDailyChallengeToAllKids();
      if (failed === 0) return;
    } catch (error) {
      this.logger.warn(
        `Daily challenge run failed, retrying once: ${(error as Error).message}`,
      );
    }
    const { failed } = await this.assignDailyChallengeToAllKids();
    if (failed > 0) {
      this.logger.error(`${failed} kids have no daily challenge after a retry`);
    }
  }

  private async findOrCreateChallenge(
    day: DailyChallengeDay,
    challengeDate: Date,
  ): Promise<DailyChallenge | null> {
    const active = await day.findActiveChallenges();
    if (active.length > 0) {
      const eligible = active.find(
        ({ story }) =>
          story.isPublished && !story.isDeleted && !isGeneratedStory(story),
      );
      if (!eligible) {
        this.logger.warn(
          `Daily challenge ${active[0].id} has no published catalogue story; no replacement is created`,
        );
      }
      return eligible ?? null;
    }

    const story = await day.findNextStory();
    if (!story) {
      this.logger.warn(
        'No published catalogue story available for the daily challenge',
      );
      return null;
    }
    return day.createChallenge({
      storyId: story.id,
      challengeDate,
      wordOfTheDay: story.title,
      meaning: firstSentence(story.description ?? ''),
    });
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
