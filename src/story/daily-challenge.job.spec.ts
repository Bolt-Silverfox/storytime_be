import { Logger } from '@nestjs/common';
import { DailyChallengeService } from './daily-challenge.service';
import { StoryService } from './story.service';

const CRON_METADATA = 'SCHEDULE_CRON_OPTIONS';

const cronHandlers = (cls: { prototype: object }) =>
  Object.getOwnPropertyNames(cls.prototype).filter((name) => {
    const member = (cls.prototype as Record<string, unknown>)[name];
    return (
      typeof member === 'function' &&
      Reflect.getMetadata(CRON_METADATA, member) !== undefined
    );
  });

const kid = (id: string) => ({ id, name: `name-${id}`, ageRange: '5-7' });
const story = (id: string) => ({
  id,
  title: `title-${id}`,
  description: 'A story. More text.',
  ageMin: 3,
  ageMax: 8,
});

const makeRepo = () => ({
  findAllKids: jest.fn().mockResolvedValue([kid('k1'), kid('k2')]),
  findStories: jest.fn().mockResolvedValue([story('s1')]),
  findAllDailyChallengeAssignments: jest.fn().mockResolvedValue([]),
  findOrCreateDailyChallenge: jest
    .fn()
    .mockImplementation((storyId: string) =>
      Promise.resolve({ id: `c-${storyId}`, storyId }),
    ),
  findOrCreateDailyChallengeAssignment: jest
    .fn()
    .mockImplementation((kidId: string, challengeId: string) =>
      Promise.resolve({
        assignment: { id: `a-${kidId}`, kidId, challengeId },
        created: true,
      }),
    ),
});

describe('daily challenge assignment job', () => {
  it('is scheduled by exactly one cron handler', () => {
    expect(cronHandlers(StoryService)).toEqual([]);
    expect(cronHandlers(DailyChallengeService)).toEqual([
      'handleDailyChallengeAssignment',
    ]);
  });

  describe('cluster lock', () => {
    const setup = (set: jest.Mock) => {
      const repo = makeRepo();
      const redis = { status: 'ready', set };
      const service = new DailyChallengeService(repo as never, redis as never);
      return { repo, redis, service };
    };

    it('runs the assignment when this worker wins the lock', async () => {
      const { repo, redis, service } = setup(jest.fn().mockResolvedValue('OK'));
      await service.handleDailyChallengeAssignment();
      expect(redis.set).toHaveBeenCalledWith(
        'cron-lock:dailyChallengeAssignment',
        expect.any(String),
        'EX',
        expect.any(Number),
        'NX',
      );
      expect(repo.findAllKids).toHaveBeenCalledTimes(1);
      expect(repo.findOrCreateDailyChallengeAssignment).toHaveBeenCalledTimes(
        2,
      );
    });

    it('skips when another worker holds the lock', async () => {
      const { repo, service } = setup(jest.fn().mockResolvedValue(null));
      await service.handleDailyChallengeAssignment();
      expect(repo.findAllKids).not.toHaveBeenCalled();
      expect(repo.findOrCreateDailyChallengeAssignment).not.toHaveBeenCalled();
    });

    it('skips when Redis is unreachable', async () => {
      const { repo, service } = setup(
        jest.fn().mockRejectedValue(new Error('redis down')),
      );
      await expect(service.handleDailyChallengeAssignment()).resolves.toBe(
        undefined,
      );
      expect(repo.findAllKids).not.toHaveBeenCalled();
    });
  });

  describe('one bad kid', () => {
    it('logs the failure and still assigns the remaining kids', async () => {
      const repo = makeRepo();
      repo.findOrCreateDailyChallengeAssignment.mockImplementation(
        (kidId: string, challengeId: string) =>
          kidId === 'k1'
            ? Promise.reject(new Error('row failed'))
            : Promise.resolve({
                assignment: { id: `a-${kidId}`, kidId, challengeId },
                created: true,
              }),
      );
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const service = new DailyChallengeService(
        repo as never,
        { status: 'ready', set: jest.fn().mockResolvedValue('OK') } as never,
      );

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 1,
        failed: 1,
      });

      expect(repo.findOrCreateDailyChallengeAssignment).toHaveBeenCalledWith(
        'k2',
        'c-s1',
      );
      expect(error).toHaveBeenCalledWith(expect.stringContaining('row failed'));
      expect(error).not.toHaveBeenCalledWith(
        expect.stringContaining('name-k1'),
      );
      error.mockRestore();
    });
  });

  describe('admin assign', () => {
    it('goes through the locked find-or-create and returns the existing row', async () => {
      const existing = {
        id: 'a-existing',
        kidId: 'k1',
        challengeId: 'c1',
        completed: false,
        completedAt: null,
        assignedAt: new Date('2026-12-24T00:00:00Z'),
      };
      const repo = {
        findKidById: jest.fn().mockResolvedValue(kid('k1')),
        findDailyChallengeById: jest
          .fn()
          .mockResolvedValue({ id: 'c1', storyId: 's1' }),
        findStoryById: jest
          .fn()
          .mockResolvedValue({ id: 's1', isPublished: true }),
        findOrCreateDailyChallengeAssignment: jest
          .fn()
          .mockResolvedValue({ assignment: existing, created: false }),
      };
      const service = new DailyChallengeService(repo as never, {} as never);

      const result = await service.assignDailyChallenge({
        kidId: 'k1',
        challengeId: 'c1',
      });

      expect(repo.findOrCreateDailyChallengeAssignment).toHaveBeenCalledWith(
        'k1',
        'c1',
      );
      expect(result.id).toBe('a-existing');
    });
  });
});
