import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import {
  clientWithConnections,
  createLockObserver,
  untilBlockedByOrSettled,
} from '@/shared/testing/lock-observer';
import { createMigratedDatabase } from '@/shared/testing/throwaway-database';
import { PrismaStoryRepository } from './repositories/prisma-story.repository';
import { DailyChallengeService } from './daily-challenge.service';
import { PrismaDailyChallengeAssignmentRepository as AchievementAssignments } from '@/achievement-progress/repositories/prisma-daily-challenge-assignment.repository';
import { PrismaDailyChallengeAssignmentRepository as ReportAssignments } from '@/reports/repositories/prisma-daily-challenge-assignment.repository';

const DAY_MS = 86_400_000;
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('daily challenge generation (real Postgres)', () => {
  const indexedDay = new Date('2300-01-10T00:00:00.000Z');
  const unindexedDay = new Date('2020-01-10T00:00:00.000Z');
  let database: Awaited<ReturnType<typeof createMigratedDatabase>>;
  let other: PrismaClient;
  let observer: PrismaClient;
  let prisma: PrismaService;
  let service: DailyChallengeService;
  let parentId: string;

  beforeAll(async () => {
    database = await createMigratedDatabase('dc_generation');
    other = clientWithConnections(database.url, 2);
    await other.$executeRawUnsafe(
      `ALTER DATABASE ${database.name} SET timezone TO 'Pacific/Auckland'`,
    );
    observer = createLockObserver(database.url);
    const sharedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = database.url;
    prisma = new PrismaService();
    process.env.DATABASE_URL = sharedUrl;
    await prisma.$connect();
    service = new DailyChallengeService(new PrismaStoryRepository(prisma));
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation();
    }
  }, 300_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma?.$disconnect();
    await other?.$disconnect();
    await observer?.$disconnect();
    await database?.drop();
  });

  const setToday = (day: Date) =>
    jest.useFakeTimers({
      now: day.getTime() + 3 * 3_600_000,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });

  beforeEach(async () => {
    setToday(indexedDay);
    parentId = (
      await prisma.user.create({
        data: { email: 'parent@example.com', passwordHash: 'x' },
      })
    ).id;
  });

  afterEach(async () => {
    jest.useRealTimers();
    await prisma.dailyChallengeAssignment.deleteMany();
    await prisma.dailyChallenge.deleteMany();
    await prisma.story.deleteMany();
    await prisma.user.deleteMany();
  });

  const createKid = async (data: { isDeleted?: boolean } = {}) =>
    (await prisma.kid.create({ data: { parentId, name: 'K', ...data } })).id;

  const createStory = async (
    data: Partial<Prisma.StoryUncheckedCreateInput> = {},
  ) =>
    (
      await prisma.story.create({
        data: {
          title: 'Owl',
          description: 'An owl flies. Then it lands.',
          language: 'english',
          coverImageUrl: 'c',
          audioUrl: '',
          isInteractive: false,
          ageMin: 1,
          ageMax: 3,
          textContent: 't',
          ...data,
        },
      })
    ).id;

  const challengeOn = async (
    storyId: string,
    challengeDate: Date,
    data: { isDeleted?: boolean } = {},
  ) =>
    (
      await prisma.dailyChallenge.create({
        data: {
          storyId,
          challengeDate,
          wordOfTheDay: 'w',
          meaning: 'm',
          ...data,
        },
      })
    ).id;

  const daysBefore = (n: number) => new Date(indexedDay.getTime() - n * DAY_MS);
  const challenges = () =>
    prisma.dailyChallenge.findMany({ where: { isDeleted: false } });
  const assignments = () =>
    prisma.dailyChallengeAssignment.findMany({ where: { isDeleted: false } });
  const backendPid = async (tx: Prisma.TransactionClient) =>
    (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]
      .pid;

  describe('choosing the story', () => {
    beforeEach(() => createKid());

    it('takes a story of the youngest age band, worded from the story, at UTC midnight', async () => {
      await createStory({ ageMin: 4, ageMax: 6 });
      const youngest = await createStory();
      await createStory({ ageMin: 7, ageMax: 9 });

      await service.assignDailyChallengeToAllKids();

      expect(await challenges()).toEqual([
        expect.objectContaining({
          storyId: youngest,
          challengeDate: indexedDay,
          wordOfTheDay: 'Owl',
          meaning: 'An owl flies.',
        }),
      ]);
    });

    it.each([
      ['An owl flies.', 'An owl flies.'],
      ['An owl flies', 'An owl flies'],
      ['', ''],
    ])('words the meaning of %p as %p', async (description, meaning) => {
      await createStory({ description });

      await service.assignDailyChallengeToAllKids();

      expect((await challenges())[0].meaning).toBe(meaning);
    });

    it('takes the least recently used story of that band, even when older bands have unused stories', async () => {
      await createStory({ ageMin: 4, ageMax: 6 });
      const yesterday = await createStory();
      const lastWeek = await createStory();
      await challengeOn(lastWeek, daysBefore(7));
      await challengeOn(yesterday, daysBefore(1));

      await service.assignDailyChallengeToAllKids();

      expect((await challenges()).map((c) => c.storyId).sort()).toEqual(
        [yesterday, lastWeek, lastWeek].sort(),
      );
    });

    it('prefers a story that was never used', async () => {
      for (const n of [1, 2, 3]) {
        await challengeOn(await createStory(), daysBefore(n));
      }
      const unused = await createStory();

      await service.assignDailyChallengeToAllKids();

      expect((await challenges()).map((c) => c.storyId)).toContain(unused);
    });

    it('counts a removed challenge as a use and ignores later scheduled days', async () => {
      const removedYesterday = await createStory();
      const scheduledLater = await createStory();
      await challengeOn(removedYesterday, daysBefore(1), { isDeleted: true });
      await challengeOn(scheduledLater, daysBefore(-3));

      await service.assignDailyChallengeToAllKids();

      expect((await challenges()).map((c) => c.storyId)).toEqual([
        scheduledLater,
        scheduledLater,
      ]);
    });

    it('never takes an unpublished or deleted story', async () => {
      await createStory({ isPublished: false });
      await createStory({ isDeleted: true });
      const visible = await createStory({ ageMin: 7, ageMax: 9 });

      await service.assignDailyChallengeToAllKids();

      expect((await challenges()).map((c) => c.storyId)).toEqual([visible]);
    });
  });

  describe('stories generated for one family', () => {
    it.each([
      ['with a creator kid', { aiGenerated: true, ageMin: 1 }, true],
      ['without a creator kid', { aiGenerated: true, ageMin: 1 }, false],
      ['with a creator kid only', { aiGenerated: false, ageMin: 1 }, true],
      ['for age 0', { aiGenerated: true, ageMin: 0 }, false],
      ['for a negative age', { aiGenerated: true, ageMin: -5 }, true],
    ])(
      'are never picked, even once every catalogue story was used: %s',
      async (_name, data, withCreator) => {
        const kidId = await createKid();
        const catalogue = await createStory({ ageMin: 4, ageMax: 6 });
        await challengeOn(catalogue, daysBefore(1));
        await createStory({
          ...data,
          creatorKidId: withCreator ? kidId : null,
        });

        await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
          assigned: 1,
          failed: 0,
        });

        expect((await challenges()).map((c) => c.storyId)).toEqual([
          catalogue,
          catalogue,
        ]);
      },
    );

    it('leave every kid failed and create nothing when no catalogue story exists', async () => {
      await createKid();
      await createStory({ aiGenerated: true });

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 0,
        failed: 1,
      });
      expect(await challenges()).toEqual([]);
    });

    it.each([
      ['generated', { aiGenerated: true }, false],
      ['made by a kid', {}, true],
    ])(
      'are not handed to other kids when the day already has a challenge on a story %s',
      async (_name, data, withCreator) => {
        setToday(unindexedDay);
        const kidId = await createKid();
        const generated = await createStory({
          ...data,
          creatorKidId: withCreator ? kidId : null,
        });
        await challengeOn(generated, unindexedDay);

        await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
          assigned: 0,
          failed: 1,
        });
        expect(await challenges()).toHaveLength(1);

        const catalogue = await challengeOn(
          await createStory(),
          new Date(unindexedDay.getTime() + 3_600_000),
        );
        await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
          assigned: 1,
          failed: 0,
        });
        expect((await assignments()).map((a) => a.challengeId)).toEqual([
          catalogue,
        ]);
      },
    );
  });

  describe('assigning every kid', () => {
    it('gives all active kids the same challenge and reports the counts', async () => {
      await createStory();
      const kids = [await createKid(), await createKid()].sort();
      await createKid({ isDeleted: true });
      const wallClock = performance.timeOrigin + performance.now();

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 2,
        failed: 0,
      });

      const rows = await assignments();
      expect(rows.map((a) => a.kidId).sort()).toEqual(kids);
      expect(new Set(rows.map((a) => a.challengeId)).size).toBe(1);
      for (const row of rows) {
        expect(Math.abs(row.assignedAt.getTime() - wallClock)).toBeLessThan(
          60_000,
        );
      }
    });

    it('a rerun reuses the challenge, skips assigned kids and picks up new ones', async () => {
      await createStory();
      await createStory();
      await createKid();
      await service.assignDailyChallengeToAllKids();
      await createKid();

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 1,
        failed: 0,
      });

      expect(await challenges()).toHaveLength(1);
      expect(await assignments()).toHaveLength(2);
    });

    it.each([
      ['an indexed day', indexedDay],
      ['a day outside the unique index', unindexedDay],
    ])(
      'overlapping runs on %s leave one challenge and one assignment per kid',
      async (_name, day) => {
        setToday(day);
        for (let i = 0; i < 5; i++) await createStory();
        await createKid();
        await createKid();

        const results = await Promise.all(
          Array.from({ length: 5 }, () =>
            service.assignDailyChallengeToAllKids(),
          ),
        );

        expect(results.map((r) => r.failed)).toEqual([0, 0, 0, 0, 0]);
        expect(results.reduce((sum, r) => sum + r.assigned, 0)).toBe(2);
        expect(await challenges()).toHaveLength(1);
        expect(await assignments()).toHaveLength(2);
      },
    );

    it('reports every kid as failed and creates nothing when no story is published', async () => {
      await createStory({ isPublished: false });
      await createKid();
      await createKid();

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 0,
        failed: 2,
      });
      expect(await challenges()).toEqual([]);
    });

    it("reports assigned kids as failed once the day's story is unpublished, without a second challenge", async () => {
      const storyId = await createStory();
      await createKid();
      await service.assignDailyChallengeToAllKids();
      await prisma.story.update({
        where: { id: storyId },
        data: { isPublished: false },
      });
      await createStory();

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 0,
        failed: 1,
      });
      expect(await challenges()).toHaveLength(1);
    });

    it('assigns again a kid whose assignment is removed while the run waits for the day', async () => {
      await createStory();
      const kidId = await createKid();
      await service.assignDailyChallengeToAllKids();
      let run: ReturnType<typeof service.assignDailyChallengeToAllKids>;

      await other.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('daily-challenge-day:2300-01-10'))`;
        run = service.assignDailyChallengeToAllKids();
        await untilBlockedByOrSettled(
          observer,
          await backendPid(tx),
          run,
          5_000,
        );
        await tx.dailyChallengeAssignment.updateMany({
          where: { kidId },
          data: { isDeleted: true },
        });
      });

      await expect(run!).resolves.toEqual({ assigned: 1, failed: 0 });
      const [replacement, ...rest] = await assignments();
      expect(rest).toEqual([]);
      await expect(
        service.getTodaysDailyChallengeAssignment(kidId),
      ).resolves.toMatchObject({ id: replacement.id });
    });

    it('leaves out a kid deleted while the run waits for it and still assigns the rest', async () => {
      await createStory();
      const leaving = await createKid();
      const staying = await createKid();
      let run: ReturnType<typeof service.assignDailyChallengeToAllKids>;

      await other.$transaction(async (tx) => {
        await tx.kid.delete({ where: { id: leaving } });
        run = service.assignDailyChallengeToAllKids();
        await untilBlockedByOrSettled(
          observer,
          await backendPid(tx),
          run,
          5_000,
        );
      });

      await expect(run!).resolves.toEqual({ assigned: 1, failed: 0 });
      expect((await assignments()).map((a) => a.kidId)).toEqual([staying]);
    });

    it('on a day that already has several challenges, adds one only for kids who cannot see any', async () => {
      setToday(unindexedDay);
      const later = new Date(unindexedDay.getTime() + 3_600_000);
      const shown = await challengeOn(await createStory(), later);
      const alsoShown = await challengeOn(await createStory(), later);
      const hidden = await challengeOn(
        await createStory({ isPublished: false }),
        unindexedDay,
      );
      const [onShown, onAlsoShown, onHidden, onNone] = [
        await createKid(),
        await createKid(),
        await createKid(),
        await createKid(),
      ];
      await prisma.dailyChallengeAssignment.createMany({
        data: [
          { kidId: onShown, challengeId: shown },
          { kidId: onAlsoShown, challengeId: alsoShown },
          { kidId: onHidden, challengeId: hidden },
        ],
      });

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 2,
        failed: 0,
      });

      expect(await challenges()).toHaveLength(3);
      for (const kidId of [onShown, onAlsoShown, onHidden, onNone]) {
        await expect(
          service.getTodaysDailyChallengeAssignment(kidId),
        ).resolves.toMatchObject({ kidId });
      }
      const perKid = (kidId: string) =>
        prisma.dailyChallengeAssignment.count({ where: { kidId } });
      expect(await perKid(onShown)).toBe(1);
      expect(await perKid(onAlsoShown)).toBe(1);
    });
  });

  describe('an instance that inserts without the day lock', () => {
    it('cannot add a second challenge: the midnight job retries and adopts the one it inserted', async () => {
      await createStory();
      await createKid();
      const storyId = await createStory();
      let job: Promise<void>;

      await other.$transaction(async (tx) => {
        await tx.dailyChallenge.create({
          data: {
            storyId,
            challengeDate: indexedDay,
            wordOfTheDay: 'w',
            meaning: 'm',
          },
        });
        job = service.handleDailyChallengeAssignment();
        await untilBlockedByOrSettled(
          observer,
          await backendPid(tx),
          job,
          5_000,
        );
      });
      await job!;

      const [only, ...rest] = await challenges();
      expect(rest).toEqual([]);
      expect(only.storyId).toBe(storyId);
      expect((await assignments()).map((a) => a.challengeId)).toEqual([
        only.id,
      ]);
    });
  });

  describe('admin create', () => {
    const dto = (storyId: string, challengeDate: Date) => ({
      storyId,
      challengeDate,
      wordOfTheDay: 'brave',
      meaning: 'ready',
    });
    const noon = (day: Date) => new Date(day.getTime() + 12 * 3_600_000);

    it.each([
      ['an indexed day', indexedDay],
      ['a day outside the unique index', unindexedDay],
    ])(
      'refuses a second challenge on %s, whatever the time of day',
      async (_name, day) => {
        const storyId = await createStory();
        await service.setDailyChallenge(dto(storyId, noon(day)));

        await expect(
          service.setDailyChallenge(dto(storyId, day)),
        ).rejects.toThrow(ConflictException);

        expect(await challenges()).toEqual([
          expect.objectContaining({ challengeDate: noon(day) }),
        ]);
      },
    );

    it.each([
      ['generated', { aiGenerated: true }, false],
      ['made by a kid', {}, true],
    ])('refuses a story %s', async (_name, data, withCreator) => {
      const storyId = await createStory({
        ...data,
        creatorKidId: withCreator ? await createKid() : null,
      });

      await expect(
        service.setDailyChallenge(dto(storyId, indexedDay)),
      ).rejects.toThrow(
        new BadRequestException(
          'A generated story cannot be the daily challenge',
        ),
      );
      expect(await challenges()).toEqual([]);
    });

    it('racing the daily run leaves one challenge', async () => {
      setToday(unindexedDay);
      const storyId = await createStory();
      await createKid();

      const outcomes = await Promise.allSettled([
        ...Array.from({ length: 3 }, () =>
          service.setDailyChallenge(dto(storyId, noon(unindexedDay))),
        ),
        service.assignDailyChallengeToAllKids(),
      ]);

      expect(outcomes[3]).toEqual({
        status: 'fulfilled',
        value: { assigned: 1, failed: 0 },
      });
      expect(await challenges()).toHaveLength(1);
    });
  });

  describe('admin assign', () => {
    it.each([
      ['generated', { aiGenerated: true }, false],
      ['made by a kid', {}, true],
    ])(
      'refuses a challenge on a story %s',
      async (_name, data, withCreator) => {
        const kidId = await createKid();
        const storyId = await createStory({
          ...data,
          creatorKidId: withCreator ? kidId : null,
        });
        const challengeId = await challengeOn(storyId, indexedDay);

        await expect(
          service.assignDailyChallenge({ kidId, challengeId }),
        ).rejects.toThrow(
          new BadRequestException(
            'A generated story cannot be the daily challenge',
          ),
        );
        expect(await assignments()).toEqual([]);
      },
    );
  });

  describe('a removed assignment', () => {
    let kidId: string;
    let challengeId: string;
    let removedId: string;
    const completedAt = new Date(indexedDay.getTime() + 3_600_000);

    beforeEach(async () => {
      kidId = await createKid();
      challengeId = await challengeOn(await createStory(), indexedDay);
      removedId = (
        await prisma.dailyChallengeAssignment.create({
          data: {
            kidId,
            challengeId,
            completed: true,
            completedAt,
            isDeleted: true,
          },
        })
      ).id;
    });

    it("is not today's assignment", async () => {
      await expect(
        service.getTodaysDailyChallengeAssignment(kidId),
      ).rejects.toThrow(NotFoundException);
    });

    it('is not in the week', async () => {
      await expect(
        service.getWeeklyDailyChallengeAssignments(kidId, indexedDay),
      ).resolves.toEqual([]);
    });

    it("is not in the kid's list", async () => {
      await expect(service.getAssignmentsForKid(kidId)).resolves.toEqual([]);
    });

    it('is not found by id', async () => {
      await expect(service.getAssignmentById(removedId)).resolves.toBeNull();
    });

    it('cannot be completed by id', async () => {
      await expect(
        service.completeDailyChallenge({ assignmentId: removedId }),
      ).rejects.toMatchObject({ code: 'P2025' });
    });

    it('does not count as an achievement', async () => {
      await expect(
        new AchievementAssignments(prisma).countCompletedForKids([kidId]),
      ).resolves.toBe(0);
    });

    it('is not completed through the badge engine lookup', async () => {
      await expect(
        new AchievementAssignments(prisma).markCompleted(kidId, challengeId),
      ).resolves.toEqual({ count: 0 });
    });

    it('is not found by the badge engine lookup', async () => {
      await expect(
        new AchievementAssignments(prisma).findFirstByKidAndChallenge(
          kidId,
          challengeId,
        ),
      ).resolves.toBeNull();
    });

    it('is not counted in a report range', async () => {
      await expect(
        new ReportAssignments(prisma).countCompletedInRange(
          kidId,
          indexedDay,
          new Date(indexedDay.getTime() + DAY_MS),
        ),
      ).resolves.toBe(0);
    });

    it('is not counted in a report since a date', async () => {
      await expect(
        new ReportAssignments(prisma).countCompletedSince(kidId, indexedDay),
      ).resolves.toBe(0);
    });
  });
});
