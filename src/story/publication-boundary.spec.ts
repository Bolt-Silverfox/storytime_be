import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { DailyChallengeService } from './daily-challenge.service';
import { StoryRecommendationService } from './story-recommendation.service';
import { StoryDailyChallengeController } from './story-daily-challenge.controller';
import { PrismaStoryRepository } from './repositories/prisma-story.repository';
import { PrismaStoryCoreRepository } from './repositories/prisma-story-core.repository';
import { PrismaStoryRecommendationRepository } from './repositories/prisma-story-recommendation.repository';
import type { StoryService } from './story.service';
import type { KidOwnershipService } from './services/kid-ownership.service';
import type { AuthenticatedRequest } from '@/shared/guards/auth.guard';

const visibleStory = { isDeleted: false, isPublished: true };
const story = (isPublished: boolean) => ({ id: 's1', isPublished });

describe('publication boundary on daily challenge, restriction and recommendation paths', () => {
  describe('DailyChallengeService.setDailyChallenge', () => {
    const dto = {
      storyId: 's1',
      challengeDate: new Date('2026-12-20'),
      wordOfTheDay: 'w',
      meaning: 'm',
    };

    const build = (found: unknown) => {
      const repo = {
        findStoryById: jest.fn().mockResolvedValue(found),
        createDailyChallenge: jest.fn().mockResolvedValue({ id: 'c1' }),
      };
      return { repo, service: new DailyChallengeService(repo as never) };
    };

    it('creates a challenge for a published story', async () => {
      const { repo, service } = build(story(true));
      await expect(service.setDailyChallenge(dto)).resolves.toEqual({
        id: 'c1',
      });
      expect(repo.createDailyChallenge).toHaveBeenCalledTimes(1);
    });

    it('rejects an unpublished story with the not-found error', async () => {
      const { repo, service } = build(story(false));
      await expect(service.setDailyChallenge(dto)).rejects.toThrow(
        new NotFoundException('Story not found'),
      );
      expect(repo.createDailyChallenge).not.toHaveBeenCalled();
    });

    it('rejects a deleted or missing story', async () => {
      const { repo, service } = build(null);
      await expect(service.setDailyChallenge(dto)).rejects.toThrow(
        new NotFoundException('Story not found'),
      );
      expect(repo.createDailyChallenge).not.toHaveBeenCalled();
    });
  });

  describe('DailyChallengeService.assignDailyChallenge', () => {
    const dto = { kidId: 'k1', challengeId: 'c1' };

    const build = (found: unknown) => {
      const repo = {
        findKidById: jest.fn().mockResolvedValue({ id: 'k1' }),
        findDailyChallengeById: jest
          .fn()
          .mockResolvedValue({ id: 'c1', storyId: 's1' }),
        findStoryById: jest.fn().mockResolvedValue(found),
        createDailyChallengeAssignment: jest.fn().mockResolvedValue({
          id: 'a1',
          kidId: 'k1',
          challengeId: 'c1',
          completed: false,
          completedAt: null,
          assignedAt: new Date('2026-12-20'),
        }),
      };
      return { repo, service: new DailyChallengeService(repo as never) };
    };

    it('assigns a challenge whose story is published', async () => {
      const { repo, service } = build(story(true));
      await expect(service.assignDailyChallenge(dto)).resolves.toMatchObject({
        id: 'a1',
      });
      expect(repo.findStoryById).toHaveBeenCalledWith('s1');
    });

    it.each([
      ['unpublished', story(false)],
      ['deleted', null],
    ])(
      'rejects a challenge whose story is %s without assigning it',
      async (_label, found) => {
        const { repo, service } = build(found);
        await expect(service.assignDailyChallenge(dto)).rejects.toThrow(
          new NotFoundException('Daily challenge not found'),
        );
        expect(repo.createDailyChallengeAssignment).not.toHaveBeenCalled();
      },
    );
  });

  describe('GET /stories/daily-challenge (date lookup)', () => {
    it('scopes the lookup to the signed-in parent', async () => {
      const storyService = {
        getDailyChallenge: jest.fn().mockResolvedValue([]),
      };
      const controller = new StoryDailyChallengeController(
        storyService as unknown as StoryService,
        {} as KidOwnershipService,
      );
      await controller.getDailyChallenge(
        { authUserData: { userId: 'parent1' } } as AuthenticatedRequest,
        '2026-12-20',
      );
      expect(storyService.getDailyChallenge).toHaveBeenCalledWith(
        '2026-12-20',
        'parent1',
      );
    });

    it('passes the parent to the repository', async () => {
      const repo = {
        findDailyChallengesByDate: jest.fn().mockResolvedValue([]),
      };
      const service = new DailyChallengeService(repo as never);
      await service.getDailyChallenge('2026-12-20', 'parent1');
      expect(repo.findDailyChallengesByDate).toHaveBeenCalledWith(
        new Date('2026-12-20'),
        'parent1',
      );
    });

    it("returns only published stories assigned to the parent's live kids", async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const repo = new PrismaStoryRepository({
        dailyChallenge: { findMany },
      } as never);
      await repo.findDailyChallengesByDate(new Date('2026-12-20'), 'parent1');
      expect(findMany.mock.calls[0][0].where).toEqual({
        challengeDate: new Date('2026-12-20'),
        isDeleted: false,
        story: visibleStory,
        assignments: {
          some: { kid: { parentId: 'parent1', isDeleted: false } },
        },
      });
    });
  });

  describe('daily challenge assignment reads', () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const findMany = jest.fn().mockResolvedValue([]);
    const repo = new PrismaStoryRepository({
      dailyChallengeAssignment: { findFirst, findMany },
    } as never);
    const today = new Date('2026-12-20');
    const tomorrow = new Date('2026-12-21');

    it("today's assignment hides unpublished and deleted stories", async () => {
      await repo.findTodaysDailyChallengeAssignment('k1', today, tomorrow);
      expect(findFirst.mock.calls[0][0].where).toEqual({
        kidId: 'k1',
        challenge: {
          challengeDate: { gte: today, lt: tomorrow },
          isDeleted: false,
          story: visibleStory,
        },
      });
    });

    it('the weekly list hides unpublished and deleted stories', async () => {
      await repo.findWeeklyDailyChallengeAssignments('k1', today, tomorrow);
      expect(findMany.mock.calls[0][0].where).toEqual({
        kidId: 'k1',
        challenge: {
          challengeDate: { gte: today, lt: tomorrow },
          isDeleted: false,
          story: visibleStory,
        },
      });
    });
  });

  describe('restrictions', () => {
    const build = (found: unknown, parentId = 'parent1') => {
      const core = {
        findKidById: jest.fn().mockResolvedValue({ id: 'k1', parentId }),
        findStoryById: jest.fn().mockResolvedValue(found),
        restrictStory: jest.fn().mockResolvedValue({ id: 'r1' }),
      };
      return {
        core,
        service: new StoryRecommendationService(core as never, {} as never),
      };
    };
    const dto = { kidId: 'k1', storyId: 's1', userId: 'parent1' };

    it('restricts a published story', async () => {
      const { core, service } = build(story(true));
      await expect(service.restrictStory(dto)).resolves.toEqual({ id: 'r1' });
      expect(core.restrictStory).toHaveBeenCalledTimes(1);
    });

    it('rejects an unpublished story with the not-found error', async () => {
      const { core, service } = build(story(false));
      await expect(service.restrictStory(dto)).rejects.toThrow(
        new NotFoundException('Story not found'),
      );
      expect(core.restrictStory).not.toHaveBeenCalled();
    });

    it("rejects another parent's kid before looking at the story", async () => {
      const { core, service } = build(story(true), 'parent2');
      await expect(service.restrictStory(dto)).rejects.toThrow(
        ForbiddenException,
      );
      expect(core.findStoryById).not.toHaveBeenCalled();
    });

    it('the restricted list hides unpublished and deleted stories', async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const repo = new PrismaStoryCoreRepository({
        restrictedStory: { findMany },
      } as never);
      await repo.findRestrictedStories('k1');
      expect(findMany.mock.calls[0][0].where).toEqual({
        kidId: 'k1',
        story: visibleStory,
      });
    });
  });

  describe('parent recommendations', () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const repo = new PrismaStoryRecommendationRepository({
      parentRecommendation: { findMany, count },
    } as never);

    it('the kid list hides unpublished and deleted stories', async () => {
      await repo.findParentRecommendationsByKidId('k1');
      expect(findMany.mock.calls[0][0].where).toEqual({
        kidId: 'k1',
        isDeleted: false,
        story: visibleStory,
      });
    });

    it('the stats count matches the list', async () => {
      await repo.countParentRecommendationsByKidId('k1');
      expect(count.mock.calls[0][0].where).toEqual({
        kidId: 'k1',
        isDeleted: false,
        story: visibleStory,
      });
    });
  });
});
