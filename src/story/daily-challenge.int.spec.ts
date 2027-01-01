import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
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
      expect(await assignments()).toHaveLength(1);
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

      expect((await challenges()).map((c) => c.id).sort()).toEqual(
        [shown, alsoShown].sort(),
      );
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

  describe('a challenge whose story is no longer published', () => {
    const replaceable = async () => {
      const storyId = await createStory();
      const finished = await createKid();
      const unfinished = await createKid();
      await service.assignDailyChallengeToAllKids();
      const [{ id: challengeId }] = await challenges();
      await prisma.dailyChallengeAssignment.updateMany({
        where: { kidId: finished },
        data: { completed: true, completedAt: new Date() },
      });
      await prisma.story.update({
        where: { id: storyId },
        data: { isPublished: false },
      });
      return { storyId, challengeId, finished, unfinished };
    };
    const assignmentOf = (kidId: string, challengeId: string) =>
      prisma.dailyChallengeAssignment.findFirstOrThrow({
        where: { kidId, challengeId },
      });

    it('is replaced by the next run, which revokes only unfinished assignments', async () => {
      const { challengeId, finished, unfinished } = await replaceable();
      const replacementStory = await createStory();

      await expect(service.assignDailyChallengeToAllKids()).resolves.toEqual({
        assigned: 2,
        failed: 0,
      });

      expect((await challenges()).map((c) => c.storyId)).toEqual([
        replacementStory,
      ]);
      const retired = await prisma.dailyChallenge.findUniqueOrThrow({
        where: { id: challengeId },
      });
      expect(await assignmentOf(unfinished, challengeId)).toMatchObject({
        isDeleted: true,
        deletedAt: retired.deletedAt,
      });
      expect(await assignmentOf(finished, challengeId)).toMatchObject({
        isDeleted: false,
      });
      expect(
        await new AchievementAssignments(prisma).countCompletedForKids([
          finished,
        ]),
      ).toBe(1);
      expect(await service.getAssignmentsForKid(finished)).toHaveLength(2);
      expect(await service.getAssignmentsForKid(unfinished)).toHaveLength(1);
    });

    it('is kept, with no second challenge, when its story is republished while the run waits', async () => {
      const { storyId, challengeId } = await replaceable();
      await createStory();
      let run: ReturnType<typeof service.assignDailyChallengeToAllKids>;

      await other.$transaction(async (tx) => {
        await tx.story.update({
          where: { id: storyId },
          data: { isPublished: true },
        });
        run = service.assignDailyChallengeToAllKids();
        await untilBlockedByOrSettled(
          observer,
          await backendPid(tx),
          run,
          5_000,
        );
      });

      await expect(run!).resolves.toEqual({ assigned: 0, failed: 0 });
      expect((await challenges()).map((c) => c.id)).toEqual([challengeId]);
    });

    it('is replaced by an admin create for that day', async () => {
      const { challengeId, unfinished } = await replaceable();
      const storyId = await createStory();

      await service.setDailyChallenge({
        storyId,
        challengeDate: indexedDay,
        wordOfTheDay: 'w',
        meaning: 'm',
      });

      expect((await challenges()).map((c) => c.storyId)).toEqual([storyId]);
      expect(await assignmentOf(unfinished, challengeId)).toMatchObject({
        isDeleted: true,
      });
    });

    it('is left alone by an admin create for a past day', async () => {
      const { challengeId } = await replaceable();
      setToday(new Date(indexedDay.getTime() + DAY_MS));

      await expect(
        service.setDailyChallenge({
          storyId: await createStory(),
          challengeDate: indexedDay,
          wordOfTheDay: 'w',
          meaning: 'm',
        }),
      ).rejects.toThrow(ConflictException);
      expect((await challenges()).map((c) => c.id)).toEqual([challengeId]);
    });

    it('is not retired by an admin create that is refused because the day also has a visible challenge', async () => {
      setToday(unindexedDay);
      const hidden = await challengeOn(
        await createStory({ isPublished: false }),
        unindexedDay,
      );
      const shown = await challengeOn(
        await createStory(),
        new Date(unindexedDay.getTime() + 3_600_000),
      );

      await expect(
        service.setDailyChallenge({
          storyId: await createStory(),
          challengeDate: unindexedDay,
          wordOfTheDay: 'w',
          meaning: 'm',
        }),
      ).rejects.toThrow(ConflictException);
      expect((await challenges()).map((c) => c.id).sort()).toEqual(
        [hidden, shown].sort(),
      );
    });

    it('has its revoked assignments removed by the documented rollback cleanup', async () => {
      const { challengeId, finished, unfinished } = await replaceable();
      await createStory();
      await service.assignDailyChallengeToAllKids();

      await prisma.$executeRawUnsafe(
        readFileSync(
          join(__dirname, '../../docs/daily-challenge-retire-rollback.sql'),
          'utf8',
        ),
      );

      const left = await prisma.dailyChallengeAssignment.findMany({
        where: { challengeId },
      });
      expect(left.map((a) => a.kidId)).toEqual([finished]);
      expect(
        await prisma.dailyChallengeAssignment.count({
          where: { kidId: unfinished },
        }),
      ).toBe(1);
    });
  });

  describe('an open assignment an older instance writes on a retired challenge', () => {
    it('is hidden, cannot be completed, and is swept by the next run of that day', async () => {
      const kidId = await createKid();
      const deletedAt = new Date('2300-01-10T01:00:00.000Z');
      const retired = await challengeOn(await createStory(), indexedDay, {
        isDeleted: true,
      });
      await prisma.dailyChallenge.update({
        where: { id: retired },
        data: { deletedAt },
      });
      const { id } = await prisma.dailyChallengeAssignment.create({
        data: { kidId, challengeId: retired },
      });
      const achievements = new AchievementAssignments(prisma);

      expect(await service.getAssignmentById(id)).toBeNull();
      expect(await service.getAssignmentsForKid(kidId)).toEqual([]);
      await expect(
        service.completeDailyChallenge({ assignmentId: id }),
      ).rejects.toMatchObject({ code: 'P2025' });
      expect(
        await achievements.findFirstByKidAndChallenge(kidId, retired),
      ).toBeNull();
      expect(await achievements.markCompleted(kidId, retired)).toEqual({
        count: 0,
      });

      await service.assignDailyChallengeToAllKids();

      expect(
        await prisma.dailyChallengeAssignment.findUnique({ where: { id } }),
      ).toMatchObject({ isDeleted: true, deletedAt });
    });
  });

  it('a run leaves open assignments on challenges removed on other days as they are', async () => {
    const challengeId = await challengeOn(await createStory(), daysBefore(1), {
      isDeleted: true,
    });
    const { id } = await prisma.dailyChallengeAssignment.create({
      data: { kidId: await createKid(), challengeId },
    });

    await service.assignDailyChallengeToAllKids();

    expect(
      await prisma.dailyChallengeAssignment.findUnique({ where: { id } }),
    ).toMatchObject({ isDeleted: false, deletedAt: null });
  });

  it('revoked assignments are not shown or counted', async () => {
    const kidId = await createKid();
    const challengeId = await challengeOn(await createStory(), indexedDay);
    await prisma.dailyChallengeAssignment.create({
      data: {
        kidId,
        challengeId,
        completed: true,
        completedAt: indexedDay,
        isDeleted: true,
      },
    });
    const reports = new ReportAssignments(prisma);
    const nextDay = new Date(indexedDay.getTime() + DAY_MS);

    await expect(
      service.getTodaysDailyChallengeAssignment(kidId),
    ).rejects.toThrow(NotFoundException);
    expect(
      await service.getWeeklyDailyChallengeAssignments(kidId, indexedDay),
    ).toEqual([]);
    expect(
      await new AchievementAssignments(prisma).countCompletedForKids([kidId]),
    ).toBe(0);
    expect(
      await reports.countCompletedInRange(kidId, indexedDay, nextDay),
    ).toBe(0);
    expect(await reports.countCompletedSince(kidId, indexedDay)).toBe(0);
  });

  describe('admin assign', () => {
    it('returns the existing assignment instead of adding a second', async () => {
      const kidId = await createKid();
      const challengeId = await challengeOn(await createStory(), indexedDay);

      const results = await Promise.all(
        [1, 2, 3].map(() =>
          service.assignDailyChallenge({ kidId, challengeId }),
        ),
      );

      expect(new Set(results.map((r) => r.id)).size).toBe(1);
      expect(await assignments()).toHaveLength(1);
    });

    it('answers not found when the challenge is retired while the assign waits', async () => {
      const kidId = await createKid();
      const challengeId = await challengeOn(await createStory(), indexedDay);
      let assign: Promise<unknown>;

      await other.$transaction(async (tx) => {
        await tx.dailyChallenge.update({
          where: { id: challengeId },
          data: { isDeleted: true, deletedAt: new Date() },
        });
        assign = service.assignDailyChallenge({ kidId, challengeId });
        await untilBlockedByOrSettled(
          observer,
          await backendPid(tx),
          assign,
          5_000,
        );
      });

      await expect(assign!).rejects.toThrow(NotFoundException);
      expect(await assignments()).toEqual([]);
    });
  });
});
