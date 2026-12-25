import { ConflictException, NotFoundException, Logger } from '@nestjs/common';
import {
  DAILY_CHALLENGE_NO_REPEAT_DAYS,
  DailyChallengeService,
} from './daily-challenge.service';
import { StoryService } from './story.service';

const CRON_METADATA = 'SCHEDULE_CRON_OPTIONS';
const DAY_MS = 24 * 60 * 60 * 1000;

const cronHandlers = (cls: { prototype: object }) =>
  Object.getOwnPropertyNames(cls.prototype).filter((name) => {
    const member = (cls.prototype as Record<string, unknown>)[name];
    return (
      typeof member === 'function' &&
      Reflect.getMetadata(CRON_METADATA, member) !== undefined
    );
  });

const NOW = new Date('2026-12-24T03:00:00.000Z');
const TODAY = new Date('2026-12-24T00:00:00.000Z');
const daysAgo = (n: number) => new Date(TODAY.getTime() - n * DAY_MS);

const kid = (id: string) => ({ id, name: `name-${id}`, ageRange: '5-7' });
const story = (id: string, ageMin = 4, ageMax = 6) => ({
  id,
  title: `title-${id}`,
  description: `First sentence of ${id}. Second sentence.`,
  ageMin,
  ageMax,
});

const makeRepo = () => ({
  findActiveDailyChallengesForDay: jest.fn().mockResolvedValue([]),
  findDailyChallengesByDate: jest.fn().mockResolvedValue([]),
  findDailyChallengeCandidates: jest.fn().mockResolvedValue([story('s1')]),
  findDailyChallengeStoryLastUse: jest.fn().mockResolvedValue([]),
  retireDailyChallenge: jest.fn().mockResolvedValue(true),
  findOrCreateDailyChallengeForDay: jest
    .fn()
    .mockImplementation((day: Date, data: { storyId: string }) =>
      Promise.resolve({
        id: `c-${data.storyId}`,
        challengeDate: day,
        ...data,
        story: { isPublished: true, isDeleted: false },
      }),
    ),
  findAllKids: jest.fn().mockResolvedValue([kid('k1'), kid('k2')]),
  findKidIdsAssignedToChallenge: jest.fn().mockResolvedValue([]),
  findOrCreateDailyChallengeAssignment: jest
    .fn()
    .mockImplementation((kidId: string, challengeId: string) =>
      Promise.resolve({
        assignment: { id: `a-${kidId}`, kidId, challengeId },
        created: true,
      }),
    ),
  findTodaysDailyChallengeAssignment: jest.fn().mockResolvedValue({ id: 'a' }),
  findWeeklyDailyChallengeAssignments: jest.fn().mockResolvedValue([]),
  findKidById: jest.fn().mockResolvedValue({ id: 'k1' }),
  findStoryById: jest.fn().mockResolvedValue({ id: 's1', isPublished: true }),
  withDayRunLock: jest
    .fn()
    .mockImplementation((_day: Date, run: () => Promise<unknown>) => run()),
  revokeOpenAssignmentsOnRetiredChallenges: jest.fn().mockResolvedValue(0),
  createDailyChallengeForDayIfAbsent: jest
    .fn()
    .mockImplementation((day: Date, data: object) =>
      Promise.resolve({ id: 'c-new', challengeDate: day, ...data }),
    ),
});

const lockWon = () => ({
  status: 'ready',
  eval: jest.fn().mockResolvedValue(0),
  set: jest.fn().mockResolvedValue('OK'),
});

const build = (repo = makeRepo(), redis = lockWon()) => ({
  repo,
  redis,
  service: new DailyChallengeService(repo as never, redis as never),
});

const chosenStoryId = (repo: ReturnType<typeof makeRepo>) =>
  (
    repo.findOrCreateDailyChallengeForDay.mock.calls[0][1] as {
      storyId: string;
    }
  ).storyId;

describe('daily challenge job', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('is scheduled by exactly one cron handler, at midnight UTC', () => {
    expect(cronHandlers(StoryService)).toEqual([]);
    expect(cronHandlers(DailyChallengeService)).toEqual([
      'handleDailyChallengeAssignment',
    ]);
    expect(
      Reflect.getMetadata(
        CRON_METADATA,
        DailyChallengeService.prototype.handleDailyChallengeAssignment,
      ),
    ).toEqual(expect.objectContaining({ timeZone: 'UTC' }));
  });

  describe('cluster lock', () => {
    it('runs the job when this worker wins the lock', async () => {
      const { repo, redis, service } = build();
      await service.handleDailyChallengeAssignment();
      expect(redis.set).toHaveBeenCalledWith(
        'cron-lock:dailyChallengeAssignment',
        expect.any(String),
        'EX',
        expect.any(Number),
        'NX',
      );
      expect(repo.findOrCreateDailyChallengeForDay).toHaveBeenCalledTimes(1);
    });

    it('skips when another worker holds the lock', async () => {
      const { repo, service } = build(makeRepo(), {
        status: 'ready',
        eval: jest.fn().mockResolvedValue(0),
        set: jest.fn().mockResolvedValue(null),
      });
      await service.handleDailyChallengeAssignment();
      expect(repo.findActiveDailyChallengesForDay).not.toHaveBeenCalled();
      expect(repo.findOrCreateDailyChallengeForDay).not.toHaveBeenCalled();
    });

    it('runs under the database lock when Redis is unreachable', async () => {
      const { repo, service } = build(makeRepo(), {
        status: 'ready',
        eval: jest.fn().mockResolvedValue(0),
        set: jest.fn().mockRejectedValue(new Error('redis down')),
      });
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await service.handleDailyChallengeAssignment();

      expect(repo.withDayRunLock).toHaveBeenCalledWith(
        TODAY,
        expect.any(Function),
      );
      expect(repo.findOrCreateDailyChallengeAssignment).toHaveBeenCalledTimes(
        2,
      );
    });
  });

  describe('picking the global challenge', () => {
    it('creates one challenge for the UTC day, worded from the story', async () => {
      const { repo, service } = build();
      await service.assignDailyChallengeToAllKids();

      expect(repo.findActiveDailyChallengesForDay).toHaveBeenCalledWith(TODAY);
      expect(repo.findOrCreateDailyChallengeForDay).toHaveBeenCalledTimes(1);
      expect(repo.findOrCreateDailyChallengeForDay).toHaveBeenCalledWith(
        TODAY,
        {
          storyId: 's1',
          wordOfTheDay: 'title-s1',
          meaning: 'First sentence of s1.',
        },
      );
    });

    it('prefers the widest age range within the youngest band', async () => {
      const repo = makeRepo();
      repo.findDailyChallengeCandidates.mockResolvedValue([
        story('narrow', 4, 6),
        story('mid', 1, 6),
        story('wide', 1, 12),
      ]);
      const { service } = build(repo);
      await service.assignDailyChallengeToAllKids();
      expect(chosenStoryId(repo)).toBe('wide');
    });

    it(`skips stories used in the last ${DAILY_CHALLENGE_NO_REPEAT_DAYS} days`, async () => {
      const repo = makeRepo();
      repo.findDailyChallengeCandidates.mockResolvedValue([
        story('recent', 1, 12),
        story('outside', 1, 9),
        story('oldest', 4, 6),
      ]);
      repo.findDailyChallengeStoryLastUse.mockResolvedValue([
        {
          storyId: 'recent',
          lastUsedAt: daysAgo(DAILY_CHALLENGE_NO_REPEAT_DAYS - 1),
        },
        {
          storyId: 'outside',
          lastUsedAt: daysAgo(DAILY_CHALLENGE_NO_REPEAT_DAYS),
        },
        { storyId: 'oldest', lastUsedAt: daysAgo(90) },
      ]);
      const { service } = build(repo);
      await service.assignDailyChallengeToAllKids();
      expect(chosenStoryId(repo)).toBe('outside');
    });

    it('falls back to the least recently used story of the youngest band when every story is in the window', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.99);
      const repo = makeRepo();
      repo.findDailyChallengeCandidates.mockResolvedValue([
        story('toddlerLastWeek', 1, 3),
        story('toddlerYesterday', 1, 3),
        story('olderLongAgo', 7, 9),
      ]);
      repo.findDailyChallengeStoryLastUse.mockResolvedValue([
        { storyId: 'toddlerYesterday', lastUsedAt: daysAgo(1) },
        { storyId: 'toddlerLastWeek', lastUsedAt: daysAgo(7) },
        { storyId: 'olderLongAgo', lastUsedAt: daysAgo(20) },
      ]);
      const { service } = build(repo);
      await service.assignDailyChallengeToAllKids();
      expect(chosenStoryId(repo)).toBe('toddlerLastWeek');
    });

    it('keeps the youngest band when legacy per-kid challenges put every story inside the window', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.99);
      const repo = makeRepo();
      repo.findDailyChallengeCandidates.mockResolvedValue([
        story('toddler', 1, 3),
        story('middle', 4, 6),
        story('older', 7, 9),
      ]);
      repo.findDailyChallengeStoryLastUse.mockResolvedValue([
        { storyId: 'toddler', lastUsedAt: daysAgo(0) },
        { storyId: 'middle', lastUsedAt: daysAgo(1) },
        { storyId: 'older', lastUsedAt: daysAgo(2) },
      ]);
      const { service } = build(repo);
      await service.assignDailyChallengeToAllKids();
      expect(chosenStoryId(repo)).toBe('toddler');
    });

    it('counts a kid the retired challenge refused as not assigned', async () => {
      const repo = makeRepo();
      repo.findOrCreateDailyChallengeAssignment.mockResolvedValueOnce(null);
      const log = jest.spyOn(Logger.prototype, 'log');
      const { service } = build(repo);

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 1,
        failed: 1,
      });
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/: 1 new assignments, 1 failed$/),
      );
    });

    it('creates nothing and warns when no published story exists', async () => {
      const repo = makeRepo();
      repo.findDailyChallengeCandidates.mockResolvedValue([]);
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const { service } = build(repo);

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 0,
        failed: 2,
      });

      expect(repo.findOrCreateDailyChallengeForDay).not.toHaveBeenCalled();
      expect(repo.findOrCreateDailyChallengeAssignment).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
    });

    it("reuses today's challenge instead of picking another story", async () => {
      const repo = makeRepo();
      repo.findActiveDailyChallengesForDay.mockResolvedValue([
        {
          id: 'existing',
          storyId: 's9',
          story: { isPublished: true, isDeleted: false },
        },
      ]);
      const { service } = build(repo);
      await service.assignDailyChallengeToAllKids();

      expect(repo.findDailyChallengeCandidates).not.toHaveBeenCalled();
      expect(repo.findOrCreateDailyChallengeForDay).not.toHaveBeenCalled();
      expect(repo.findOrCreateDailyChallengeAssignment).toHaveBeenCalledWith(
        'k1',
        'existing',
      );
    });
    describe('with the real three-band catalogue (pending product confirmation, D142)', () => {
      const catalogue = [
        story('toddler', 1, 3),
        story('middle', 4, 6),
        story('older', 7, 9),
      ];

      it('picks the youngest band', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0.99);
        const repo = makeRepo();
        repo.findDailyChallengeCandidates.mockResolvedValue(catalogue);
        const { service } = build(repo);
        await service.assignDailyChallengeToAllKids();
        expect(chosenStoryId(repo)).toBe('toddler');
      });

      it('moves to the next band only when the younger one is inside the no-repeat window', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0.99);
        const repo = makeRepo();
        repo.findDailyChallengeCandidates.mockResolvedValue(catalogue);
        repo.findDailyChallengeStoryLastUse.mockResolvedValue([
          { storyId: 'toddler', lastUsedAt: daysAgo(1) },
        ]);
        const { service } = build(repo);
        await service.assignDailyChallengeToAllKids();
        expect(chosenStoryId(repo)).toBe('middle');
      });
    });

    it.each([
      ['unpublished', { isPublished: false, isDeleted: false }],
      ['deleted', { isPublished: true, isDeleted: true }],
    ])(
      "replaces today's challenge when its story is %s",
      async (_label, visibility) => {
        const repo = makeRepo();
        repo.findActiveDailyChallengesForDay.mockResolvedValue([
          { id: 'stale', storyId: 'gone', story: visibility },
        ]);
        const { service } = build(repo);

        await service.assignDailyChallengeToAllKids();

        expect(repo.retireDailyChallenge).toHaveBeenCalledWith('stale');
        expect(repo.findOrCreateDailyChallengeForDay).toHaveBeenCalledTimes(1);
        expect(chosenStoryId(repo)).toBe('s1');
        expect(repo.findOrCreateDailyChallengeAssignment.mock.calls).toEqual([
          ['k1', 'c-s1'],
          ['k2', 'c-s1'],
        ]);
      },
    );
  });

  describe('a legacy day with several active challenges', () => {
    type Row = {
      id: string;
      storyId: string;
      isDeleted: boolean;
      story: { isPublished: boolean; isDeleted: boolean };
    };

    const legacyDay = (rows: Row[]) => {
      const repo = makeRepo();
      const active = () => rows.filter((row) => !row.isDeleted);
      const hidden = (row: Row) =>
        !row.story.isPublished || row.story.isDeleted;
      repo.findActiveDailyChallengesForDay.mockImplementation(() =>
        Promise.resolve(active()),
      );
      repo.retireDailyChallenge.mockImplementation((id: string) => {
        const row = rows.find((r) => r.id === id && !r.isDeleted);
        if (!row || !hidden(row)) return Promise.resolve(false);
        row.isDeleted = true;
        return Promise.resolve(true);
      });
      repo.findOrCreateDailyChallengeForDay.mockImplementation(
        (_day: Date, data: { storyId: string }) => {
          const existing = active()[0];
          if (existing) return Promise.resolve(existing);
          const row = {
            id: `c-${data.storyId}`,
            storyId: data.storyId,
            isDeleted: false,
            story: { isPublished: true, isDeleted: false },
          };
          rows.push(row);
          return Promise.resolve(row);
        },
      );
      return repo;
    };

    const unpublished = (id: string): Row => ({
      id,
      storyId: `story-${id}`,
      isDeleted: false,
      story: { isPublished: false, isDeleted: false },
    });

    it('retires every hidden challenge and assigns kids only to a visible one', async () => {
      const rows = [unpublished('c1'), unpublished('c2')];
      const repo = legacyDay(rows);
      const { service } = build(repo);

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 2,
        failed: 0,
      });

      expect(rows.filter((row) => !row.isDeleted).map((row) => row.id)).toEqual(
        ['c-s1'],
      );
      expect(repo.findOrCreateDailyChallengeAssignment.mock.calls).toEqual([
        ['k1', 'c-s1'],
        ['k2', 'c-s1'],
      ]);
    });

    it('keeps a visible legacy challenge and retires the hidden ones', async () => {
      const visible: Row = {
        id: 'c2',
        storyId: 'story-c2',
        isDeleted: false,
        story: { isPublished: true, isDeleted: false },
      };
      const rows = [unpublished('c1'), visible];
      const repo = legacyDay(rows);
      const { service } = build(repo);

      await service.assignDailyChallengeToAllKids();

      expect(repo.findDailyChallengeCandidates).not.toHaveBeenCalled();
      expect(repo.findOrCreateDailyChallengeAssignment.mock.calls).toEqual([
        ['k1', 'c2'],
        ['k2', 'c2'],
      ]);
    });

    it('assigns nobody when the challenge it gets back is still hidden', async () => {
      const repo = legacyDay([]);
      repo.findOrCreateDailyChallengeForDay.mockResolvedValue(
        unpublished('c9'),
      );
      repo.retireDailyChallenge.mockResolvedValue(false);
      const { service } = build(repo);

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 0,
        failed: 2,
      });
      expect(repo.findOrCreateDailyChallengeAssignment).not.toHaveBeenCalled();
    });
  });

  describe('one run at a time per UTC day', () => {
    const callsOutsideTheLock = (repo: ReturnType<typeof makeRepo>) => {
      let held = false;
      const outside: string[] = [];
      for (const [name, fn] of Object.entries(repo)) {
        if (name === 'withDayRunLock') continue;
        const impl = fn.getMockImplementation();
        fn.mockImplementation((...args: unknown[]) => {
          if (!held) outside.push(name);
          return impl?.(...args);
        });
      }
      repo.withDayRunLock.mockImplementation(
        async (_day: Date, run: () => Promise<unknown>) => {
          held = true;
          try {
            return await run();
          } finally {
            held = false;
          }
        },
      );
      return outside;
    };

    it('picks, retires, assigns and cleans up under the lock of the day', async () => {
      const repo = makeRepo();
      repo.findActiveDailyChallengesForDay.mockResolvedValue([
        {
          id: 'stale',
          storyId: 'gone',
          story: { isPublished: false, isDeleted: false },
        },
      ]);
      const outside = callsOutsideTheLock(repo);
      const { service } = build(repo);

      await service.assignDailyChallengeToAllKids();

      expect(repo.withDayRunLock).toHaveBeenCalledWith(
        TODAY,
        expect.any(Function),
      );
      expect(repo.retireDailyChallenge).toHaveBeenCalledWith('stale');
      expect(repo.revokeOpenAssignmentsOnRetiredChallenges).toHaveBeenCalled();
      expect(outside).toEqual([]);
    });

    it('creates an admin challenge under the lock of its day', async () => {
      const repo = makeRepo();
      const outside = callsOutsideTheLock(repo);
      const { service } = build(repo);

      await service.setDailyChallenge({
        storyId: 's1',
        challengeDate: new Date('2026-12-31T15:30:00.000Z'),
        wordOfTheDay: 'w',
        meaning: 'm',
      });

      expect(repo.withDayRunLock).toHaveBeenCalledWith(
        new Date('2026-12-31T00:00:00.000Z'),
        expect.any(Function),
      );
      expect(outside).not.toContain('createDailyChallengeForDayIfAbsent');
    });

    it('starts an overlapping run only after the first one finished', async () => {
      const repo = makeRepo();
      let queue = Promise.resolve();
      repo.withDayRunLock.mockImplementation(
        (_day: Date, run: () => Promise<unknown>) => {
          const result = queue.then(run);
          queue = result.then(
            () => undefined,
            () => undefined,
          );
          return result;
        },
      );
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const defaultAssign =
        repo.findOrCreateDailyChallengeAssignment.getMockImplementation()!;
      repo.findOrCreateDailyChallengeAssignment.mockImplementationOnce(
        async (kidId: string, challengeId: string) => {
          await gate;
          return defaultAssign(kidId, challengeId);
        },
      );
      const { service } = build(repo);

      const first = service.assignDailyChallengeToAllKids();
      const second = service.assignDailyChallengeToAllKids();
      await jest.advanceTimersByTimeAsync(0);

      expect(repo.findActiveDailyChallengesForDay).toHaveBeenCalledTimes(1);
      release();
      await Promise.all([first, second]);
      expect(repo.findActiveDailyChallengesForDay).toHaveBeenCalledTimes(2);
    });
  });

  describe('reading the admin date lookup', () => {
    it('queries the whole UTC day of the requested timestamp', async () => {
      const repo = makeRepo();
      const { service } = build(repo);

      await service.getDailyChallenge('2026-12-24T15:30:00.000Z');

      expect(repo.findDailyChallengesByDate).toHaveBeenCalledWith(TODAY);
    });
  });

  it('computes last use as of the generation day', async () => {
    const repo = makeRepo();
    const { service } = build(repo);
    await service.assignDailyChallengeToAllKids();
    expect(repo.findDailyChallengeStoryLastUse).toHaveBeenCalledWith(TODAY);
  });

  describe('assigning kids', () => {
    it('assigns every kid to the same challenge', async () => {
      const { repo, service } = build();
      await service.assignDailyChallengeToAllKids();
      expect(repo.findOrCreateDailyChallengeAssignment.mock.calls).toEqual([
        ['k1', 'c-s1'],
        ['k2', 'c-s1'],
      ]);
    });

    it('leaves kids that already have an assignment alone', async () => {
      const repo = makeRepo();
      repo.findKidIdsAssignedToChallenge.mockResolvedValue(['k1']);
      const { service } = build(repo);
      await service.assignDailyChallengeToAllKids();
      expect(repo.findKidIdsAssignedToChallenge).toHaveBeenCalledWith('c-s1');
      expect(repo.findOrCreateDailyChallengeAssignment.mock.calls).toEqual([
        ['k2', 'c-s1'],
      ]);
    });

    it('a same-day rerun after the story pool changed adds no second assignment', async () => {
      const repo = makeRepo();
      let todays: unknown = null;
      const assigned = new Map<string, string[]>();
      repo.findActiveDailyChallengesForDay.mockImplementation(() =>
        Promise.resolve(todays ? [todays] : []),
      );
      repo.findOrCreateDailyChallengeForDay.mockImplementation(
        (_day: Date, data: { storyId: string }) => {
          todays ??= {
            id: `c-${data.storyId}`,
            storyId: data.storyId,
            story: { isPublished: true, isDeleted: false },
          };
          return Promise.resolve(todays);
        },
      );
      repo.findKidIdsAssignedToChallenge.mockImplementation((id: string) =>
        Promise.resolve(assigned.get(id) ?? []),
      );
      repo.findOrCreateDailyChallengeAssignment.mockImplementation(
        (kidId: string, challengeId: string) => {
          assigned.set(challengeId, [
            ...(assigned.get(challengeId) ?? []),
            kidId,
          ]);
          return Promise.resolve({
            assignment: { id: `a-${kidId}`, kidId, challengeId },
            created: true,
          });
        },
      );
      const { service } = build(repo);

      await service.assignDailyChallengeToAllKids();
      repo.findDailyChallengeCandidates.mockResolvedValue([
        story('other', 1, 3),
      ]);
      repo.findDailyChallengeStoryLastUse.mockResolvedValue([
        { storyId: 's1', lastUsedAt: TODAY },
      ]);
      await service.assignDailyChallengeToAllKids();

      expect(Object.fromEntries(assigned)).toEqual({ 'c-s1': ['k1', 'k2'] });
    });

    it('logs one failing kid by masked id and still assigns the rest', async () => {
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
      const { service } = build(repo);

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
    });
  });

  describe('reading by UTC day', () => {
    it("looks up today's assignment between UTC midnights", async () => {
      const { repo, service } = build();
      await service.getTodaysDailyChallengeAssignment('k1');
      expect(repo.findTodaysDailyChallengeAssignment).toHaveBeenCalledWith(
        'k1',
        TODAY,
        new Date('2026-12-25T00:00:00.000Z'),
      );
    });
  });

  describe('setDailyChallenge', () => {
    const dto = {
      storyId: 's1',
      challengeDate: new Date('2026-12-24T15:30:00.000Z'),
      wordOfTheDay: 'w',
      meaning: 'm',
    };

    it('creates the challenge on its UTC day through the day lock', async () => {
      const repo = makeRepo();
      const { service } = build(repo);

      await expect(service.setDailyChallenge(dto)).resolves.toEqual(
        expect.objectContaining({ id: 'c-new' }),
      );
      expect(repo.createDailyChallengeForDayIfAbsent).toHaveBeenCalledWith(
        TODAY,
        { storyId: 's1', wordOfTheDay: 'w', meaning: 'm' },
      );
    });

    it('answers 409 when the day already has a challenge', async () => {
      const repo = makeRepo();
      repo.createDailyChallengeForDayIfAbsent.mockResolvedValue(null);
      const { service } = build(repo);

      await expect(service.setDailyChallenge(dto)).rejects.toBeInstanceOf(
        ConflictException,
      );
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

    it('answers 404 when the challenge was retired', async () => {
      const repo = {
        findKidById: jest.fn().mockResolvedValue(kid('k1')),
        findDailyChallengeById: jest
          .fn()
          .mockResolvedValue({ id: 'c1', storyId: 's1' }),
        findStoryById: jest
          .fn()
          .mockResolvedValue({ id: 's1', isPublished: true }),
        findOrCreateDailyChallengeAssignment: jest.fn().mockResolvedValue(null),
      };
      const service = new DailyChallengeService(repo as never, {} as never);

      await expect(
        service.assignDailyChallenge({ kidId: 'k1', challengeId: 'c1' }),
      ).rejects.toThrow(new NotFoundException('Daily challenge not found'));
    });
  });
});
