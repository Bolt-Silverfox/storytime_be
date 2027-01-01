import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { DailyChallengeService } from './daily-challenge.service';
import { StoryRecommendationService } from './story-recommendation.service';
import { PrismaStoryRepository } from './repositories/prisma-story.repository';
import { PrismaStoryCoreRepository } from './repositories/prisma-story-core.repository';
import { PrismaStoryRecommendationRepository } from './repositories/prisma-story-recommendation.repository';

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
        withDayRunLock: jest.fn((_day: Date, run: () => Promise<unknown>) =>
          run(),
        ),
        createDailyChallengeForDayIfAbsent: jest
          .fn()
          .mockResolvedValue({ id: 'c1' }),
      };
      return {
        repo,
        service: new DailyChallengeService(repo as never, {} as never),
      };
    };

    it('creates a challenge for a published story', async () => {
      const { repo, service } = build(story(true));
      await expect(service.setDailyChallenge(dto)).resolves.toEqual({
        id: 'c1',
      });
      expect(repo.createDailyChallengeForDayIfAbsent).toHaveBeenCalledTimes(1);
    });

    it('rejects an unpublished story with the not-found error', async () => {
      const { repo, service } = build(story(false));
      await expect(service.setDailyChallenge(dto)).rejects.toThrow(
        new NotFoundException('Story not found'),
      );
      expect(repo.createDailyChallengeForDayIfAbsent).not.toHaveBeenCalled();
    });

    it('rejects a deleted or missing story', async () => {
      const { repo, service } = build(null);
      await expect(service.setDailyChallenge(dto)).rejects.toThrow(
        new NotFoundException('Story not found'),
      );
      expect(repo.createDailyChallengeForDayIfAbsent).not.toHaveBeenCalled();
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
        findOrCreateDailyChallengeAssignment: jest.fn().mockResolvedValue({
          assignment: {
            id: 'a1',
            kidId: 'k1',
            challengeId: 'c1',
            completed: false,
            completedAt: null,
            assignedAt: new Date('2026-12-20'),
          },
          created: true,
        }),
      };
      return {
        repo,
        service: new DailyChallengeService(repo as never, {} as never),
      };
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
        expect(
          repo.findOrCreateDailyChallengeAssignment,
        ).not.toHaveBeenCalled();
      },
    );
  });

  describe('GET /stories/daily-challenge (date lookup)', () => {
    const date = new Date('2026-12-20');
    const lookup = async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const repo = new PrismaStoryRepository({
        dailyChallenge: { findMany },
      } as never);
      await repo.findDailyChallengesByDate(date);
      return findMany.mock.calls[0][0].where;
    };

    it('returns an unassigned challenge so a caller can recover it after an interrupted create', async () => {
      expect(await lookup()).not.toHaveProperty('assignments');
    });

    it('never returns a challenge whose story is unpublished or deleted', async () => {
      expect(await lookup()).toEqual({
        challengeDate: { gte: date, lt: new Date('2026-12-21') },
        isDeleted: false,
        story: visibleStory,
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
        isDeleted: false,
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
        isDeleted: false,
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
