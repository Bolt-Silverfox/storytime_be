import { randomInt, randomUUID } from 'crypto';
import type { DailyChallengeAssignment } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import {
  clientWithConnections,
  createLockObserver,
  untilBlockedByOrSettled,
} from '@/shared/testing/lock-observer';
import { ConflictException } from '@nestjs/common';
import { PrismaStoryRepository } from './prisma-story.repository';
import type { DailyChallengeDay } from './story.repository.interface';
import { DailyChallengeService } from '../daily-challenge.service';
import { PrismaDailyChallengeAssignmentRepository as AchievementAssignments } from '@/achievement-progress/repositories/prisma-daily-challenge-assignment.repository';
import { PrismaDailyChallengeAssignmentRepository as ReportAssignments } from '@/reports/repositories/prisma-daily-challenge-assignment.repository';

const RUNS = 5;
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('PrismaStoryRepository daily challenge (integration)', () => {
  const raw = clientWithConnections(process.env.DATABASE_URL, 2);
  const observer = createLockObserver(process.env.DATABASE_URL);
  let prisma: PrismaService;
  let repo: PrismaStoryRepository;
  let userId: string;
  let kidId: string;
  let storyIds: string[];
  let day: Date;

  const createStory = async (
    data: { isPublished?: boolean; isDeleted?: boolean } = {},
  ) => {
    const { id } = await prisma.story.create({
      data: {
        title: 'dc-int',
        description: 'd',
        language: 'english',
        coverImageUrl: 'c',
        audioUrl: '',
        isInteractive: false,
        ageMin: 3,
        ageMax: 8,
        textContent: 't',
        ...data,
      },
    });
    storyIds.push(id);
    return id;
  };

  const content = (storyId: string) => ({
    storyId,
    wordOfTheDay: 'dc-int',
    meaning: 'd',
  });

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    repo = new PrismaStoryRepository(prisma);
  });

  beforeEach(async () => {
    userId = '';
    kidId = '';
    storyIds = [];
    day = new Date(Date.UTC(2300 + randomInt(0, 5000), 0, 1));
    const user = await prisma.user.create({
      data: { email: `dc-int-${randomUUID()}@example.com`, passwordHash: 'x' },
    });
    userId = user.id;
    kidId = (await prisma.kid.create({ data: { parentId: userId, name: 'K' } }))
      .id;
  });

  afterEach(async () => {
    if (kidId) {
      await prisma.dailyChallengeAssignment.deleteMany({ where: { kidId } });
    }
    if (storyIds.length > 0) {
      await prisma.dailyChallengeAssignment.deleteMany({
        where: { challenge: { storyId: { in: storyIds } } },
      });
      await prisma.dailyChallenge.deleteMany({
        where: { storyId: { in: storyIds } },
      });
      await prisma.story.deleteMany({ where: { id: { in: storyIds } } });
    }
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await raw.$disconnect();
    await observer.$disconnect();
  });

  const activeOnDay = () =>
    prisma.dailyChallenge.count({
      where: {
        challengeDate: { gte: day, lt: new Date(day.getTime() + 86_400_000) },
        isDeleted: false,
      },
    });

  it('concurrent runs create one challenge for the day', async () => {
    const storyId = await createStory();

    const results = await Promise.all(
      Array.from({ length: RUNS }, () =>
        repo.findOrCreateDailyChallengeForDay(day, content(storyId)),
      ),
    );

    expect(new Set(results.map((c) => c.id)).size).toBe(1);
    expect(await activeOnDay()).toBe(1);
  });

  it("returns the day's challenge instead of creating another for a different story", async () => {
    const first = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory()),
    );
    const again = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory()),
    );

    expect(again.id).toBe(first.id);
    expect(await activeOnDay()).toBe(1);
  });

  it('re-finds the winner when its insert lands between our check and our insert', async () => {
    const winnerStory = await createStory();
    const loserStory = await createStory();
    let racing: Promise<{ id: string }> | undefined;

    const winner = await raw.$transaction(async (tx) => {
      const row = await tx.dailyChallenge.create({
        data: { ...content(winnerStory), challengeDate: day },
      });
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      racing = repo.findOrCreateDailyChallengeForDay(day, content(loserStory));
      await untilBlockedByOrSettled(observer, pid, racing, 5_000);
      return row;
    });

    await expect(racing).resolves.toEqual(
      expect.objectContaining({ id: winner.id }),
    );
    expect(await activeOnDay()).toBe(1);
  });

  it('a soft-deleted challenge does not block the day', async () => {
    const storyId = await createStory();
    await prisma.dailyChallenge.create({
      data: { ...content(storyId), challengeDate: day, isDeleted: true },
    });

    const created = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(storyId),
    );

    expect(created.isDeleted).toBe(false);
    expect(await activeOnDay()).toBe(1);
  });

  it('concurrent runs create one assignment per kid and challenge', async () => {
    const challenge = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory()),
    );

    const results = await Promise.all(
      Array.from({ length: RUNS }, () =>
        repo.findOrCreateDailyChallengeAssignment(kidId, challenge.id),
      ),
    );

    expect(results.filter((r) => r?.created)).toHaveLength(1);
    expect(
      await prisma.dailyChallengeAssignment.count({
        where: { kidId, challengeId: challenge.id, isDeleted: false },
      }),
    ).toBe(1);
  });

  it('kid reads skip soft-deleted assignments', async () => {
    const challenge = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory()),
    );
    const removed = await prisma.dailyChallengeAssignment.create({
      data: { kidId, challengeId: challenge.id, isDeleted: true },
    });
    const kept = (
      await repo.findOrCreateDailyChallengeAssignment(kidId, challenge.id)
    )?.assignment as DailyChallengeAssignment;
    const tomorrow = new Date(day.getTime() + 86_400_000);

    expect(kept.id).not.toBe(removed.id);
    expect(
      (await repo.findDailyChallengeAssignmentsForKid(kidId)).map((a) => a.id),
    ).toEqual([kept.id]);
    expect(
      (await repo.findTodaysDailyChallengeAssignment(kidId, day, tomorrow))?.id,
    ).toBe(kept.id);
    expect(
      (
        await repo.findWeeklyDailyChallengeAssignments(kidId, day, tomorrow)
      ).map((a) => a.id),
    ).toEqual([kept.id]);
  });

  it('only offers published, non-deleted stories as candidates', async () => {
    const published = await createStory();
    const draft = await createStory({ isPublished: false });
    const deleted = await createStory({ isDeleted: true });

    const ids = (await repo.findDailyChallengeCandidates()).map((s) => s.id);

    expect(ids).toContain(published);
    expect(ids).not.toContain(draft);
    expect(ids).not.toContain(deleted);
  });

  it("reports today's challenge story visibility", async () => {
    const draft = await createStory({ isPublished: false });
    await repo.findOrCreateDailyChallengeForDay(day, content(draft));

    const [found] = await repo.findActiveDailyChallengesForDay(day);

    expect(found?.story).toEqual({ isPublished: false, isDeleted: false });
  });

  it('retiring a challenge soft-deletes it and its assignments so the day can be re-picked', async () => {
    const stale = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory({ isPublished: false })),
    );
    await repo.findOrCreateDailyChallengeAssignment(kidId, stale.id);

    await repo.retireDailyChallenge(stale.id);
    const replacement = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory()),
    );

    expect(replacement.id).not.toBe(stale.id);
    expect(await activeOnDay()).toBe(1);
    expect(
      await prisma.dailyChallengeAssignment.count({
        where: { challengeId: stale.id, isDeleted: false },
      }),
    ).toBe(0);
  });

  it("retiring keeps a kid's completed assignment in history and counts", async () => {
    const stale = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory({ isPublished: false })),
    );
    const otherKid = (
      await prisma.kid.create({ data: { parentId: userId, name: 'K2' } })
    ).id;
    const done = await prisma.dailyChallengeAssignment.create({
      data: {
        kidId,
        challengeId: stale.id,
        completed: true,
        completedAt: new Date(),
      },
    });
    const open = await prisma.dailyChallengeAssignment.create({
      data: { kidId: otherKid, challengeId: stale.id },
    });

    await repo.retireDailyChallenge(stale.id);

    expect(
      await new AchievementAssignments(prisma).countCompletedForKids([kidId]),
    ).toBe(1);
    expect(
      (await repo.findDailyChallengeAssignmentsForKid(kidId)).map((a) => a.id),
    ).toEqual([done.id]);
    expect(await repo.findDailyChallengeAssignmentById(done.id)).not.toBeNull();
    expect(await repo.findDailyChallengeAssignmentById(open.id)).toBeNull();
  });

  it('does not assign a kid to a retired challenge', async () => {
    const stale = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory({ isPublished: false })),
    );
    await expect(repo.retireDailyChallenge(stale.id)).resolves.toBe(true);

    await expect(
      repo.findOrCreateDailyChallengeAssignment(kidId, stale.id),
    ).resolves.toBeNull();
    expect(
      await prisma.dailyChallengeAssignment.count({ where: { kidId } }),
    ).toBe(0);
  });

  it('does not assign a kid to a challenge retired while the assignment was in flight', async () => {
    const stale = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(await createStory()),
    );
    let racing: Promise<unknown> | undefined;

    await raw.$transaction(async (tx) => {
      await tx.dailyChallenge.update({
        where: { id: stale.id },
        data: { isDeleted: true, deletedAt: new Date() },
      });
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      racing = repo.findOrCreateDailyChallengeAssignment(kidId, stale.id);
      await untilBlockedByOrSettled(observer, pid, racing, 5_000);
    });

    await expect(racing).resolves.toBeNull();
    expect(
      await prisma.dailyChallengeAssignment.count({
        where: { kidId, isDeleted: false },
      }),
    ).toBe(0);
  });

  describe('a day before the one-per-day index cutoff', () => {
    let past: Date;
    const onPastDay = () =>
      prisma.dailyChallenge.count({
        where: {
          challengeDate: {
            gte: past,
            lt: new Date(past.getTime() + 86_400_000),
          },
          isDeleted: false,
        },
      });

    beforeEach(() => {
      past = new Date(
        Date.UTC(1900 + randomInt(0, 90), randomInt(0, 12), randomInt(1, 28)),
      );
    });

    it('admin create refuses a second active challenge for the day', async () => {
      const first = await repo.createDailyChallengeForDayIfAbsent(
        past,
        content(await createStory()),
      );
      const second = await repo.createDailyChallengeForDayIfAbsent(
        past,
        content(await createStory()),
      );

      expect(first).not.toBeNull();
      expect(second).toBeNull();
      expect(await onPastDay()).toBe(1);
    });

    it('concurrent admin creates leave one challenge', async () => {
      const storyId = await createStory();

      const results = await Promise.all(
        Array.from({ length: RUNS }, () =>
          repo.createDailyChallengeForDayIfAbsent(past, content(storyId)),
        ),
      );

      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await onPastDay()).toBe(1);
    });

    it("today's lookup picks the same row every time on a legacy day with several", async () => {
      const storyId = await createStory();
      const [low, high] = [randomUUID(), randomUUID()].sort();
      for (const id of [high, low]) {
        await prisma.dailyChallenge.create({
          data: { id, ...content(storyId), challengeDate: past },
        });
      }

      const [found] = await repo.findActiveDailyChallengesForDay(past);

      expect(found?.id).toBe(low);
    });

    it('lists every active challenge of a legacy day with its story visibility', async () => {
      const hidden = await createStory({ isPublished: false });
      const shown = await createStory();
      const [low, high] = [randomUUID(), randomUUID()].sort();
      await prisma.dailyChallenge.create({
        data: { id: high, ...content(shown), challengeDate: past },
      });
      await prisma.dailyChallenge.create({
        data: {
          id: low,
          ...content(hidden),
          challengeDate: new Date(past.getTime() + 3_600_000),
        },
      });

      const rows = await repo.findActiveDailyChallengesForDay(past);

      expect(rows.map((row) => [row.id, row.story.isPublished])).toEqual([
        [high, true],
        [low, false],
      ]);
    });
  });

  it('does not retire a challenge whose story is visible', async () => {
    const storyId = await createStory();
    const challenge = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(storyId),
    );
    await prisma.dailyChallengeAssignment.create({
      data: { kidId, challengeId: challenge.id },
    });

    await expect(repo.retireDailyChallenge(challenge.id)).resolves.toBe(false);

    expect(await activeOnDay()).toBe(1);
    expect(
      await prisma.dailyChallengeAssignment.count({
        where: { kidId, isDeleted: false },
      }),
    ).toBe(1);
  });

  it('does not retire a challenge whose story is republished while the retire waits', async () => {
    const storyId = await createStory({ isPublished: false });
    const challenge = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(storyId),
    );
    let racing: Promise<boolean> | undefined;

    await raw.$transaction(async (tx) => {
      await tx.story.update({
        where: { id: storyId },
        data: { isPublished: true },
      });
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      racing = repo.retireDailyChallenge(challenge.id);
      await untilBlockedByOrSettled(observer, pid, racing, 5_000);
    });

    await expect(racing).resolves.toBe(false);
    expect(await activeOnDay()).toBe(1);
  });

  it("a second retire of the same challenge changes nothing, so its assignments keep the challenge's deletion time", async () => {
    const storyId = await createStory({ isPublished: false });
    const challenge = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(storyId),
    );
    await prisma.dailyChallengeAssignment.create({
      data: { kidId, challengeId: challenge.id },
    });
    let racing: Promise<boolean[]> | undefined;

    await raw.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "daily_challenges" WHERE "id" = ${challenge.id} FOR UPDATE`;
      const [{ pid }] = await tx.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      const first = repo.retireDailyChallenge(challenge.id);
      await untilBlockedByOrSettled(observer, pid, first, 5_000);
      const second = repo.retireDailyChallenge(challenge.id);
      await untilBlockedByOrSettled(observer, pid, second, 5_000);
      racing = Promise.all([first, second]);
    });

    expect((await racing)?.filter(Boolean)).toHaveLength(1);
    const retired = await prisma.dailyChallenge.findUnique({
      where: { id: challenge.id },
    });
    const revoked = await prisma.dailyChallengeAssignment.findFirst({
      where: { kidId },
    });
    expect(revoked?.isDeleted).toBe(true);
    expect(revoked?.deletedAt).toEqual(retired?.deletedAt);
  });

  describe('whole runs on a real database', () => {
    const NOON = 12 * 3_600_000;
    let otherKid: string;

    const scopedService = (
      only: { stories: string[] },
      assign?: PrismaStoryRepository['findOrCreateDailyChallengeAssignment'],
    ) => {
      const scoped = Object.create(repo) as PrismaStoryRepository;
      Object.assign(scoped, {
        findAllKids: () =>
          prisma.kid.findMany({ where: { id: { in: [kidId, otherKid] } } }),
        inDailyChallengeDay: <T>(
          d: Date,
          work: (dayRepo: DailyChallengeDay) => Promise<T>,
        ) =>
          repo.inDailyChallengeDay(d, (dayRepo) =>
            work({
              ...dayRepo,
              findDailyChallengeCandidates: async () =>
                (await dayRepo.findDailyChallengeCandidates()).filter((s) =>
                  only.stories.includes(s.id),
                ),
            }),
          ),
        ...(assign ? { findOrCreateDailyChallengeAssignment: assign } : {}),
      });
      return new DailyChallengeService(scoped, {} as never);
    };

    beforeEach(async () => {
      otherKid = (
        await prisma.kid.create({ data: { parentId: userId, name: 'K2' } })
      ).id;
      jest.useFakeTimers({
        now: new Date(day.getTime() + 3 * 3_600_000),
        advanceTimers: true,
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
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const activeAssignments = () =>
      prisma.dailyChallengeAssignment.findMany({
        where: { kidId: { in: [kidId, otherKid] }, isDeleted: false },
      });

    it('two overlapping runs leave one challenge and one assignment per kid', async () => {
      const shown = await createStory();
      const service = scopedService({ stories: [shown] });

      const results = await Promise.all([
        service.assignDailyChallengeToAllKids(),
        service.assignDailyChallengeToAllKids(),
      ]);

      expect(results.map((r) => r.failed)).toEqual([0, 0]);
      expect(results[0].assigned + results[1].assigned).toBe(2);
      expect(await activeOnDay()).toBe(1);
      const assignments = await activeAssignments();
      expect(assignments.map((a) => a.kidId).sort()).toEqual(
        [kidId, otherKid].sort(),
      );
      expect(new Set(assignments.map((a) => a.challengeId)).size).toBe(1);
    });

    it('an admin create for the day answers while a run is still assigning', async () => {
      const shown = await createStory();
      const adminStory = await createStory();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const atGate = new Promise<void>((resolve) => (reached = resolve));
      const service = scopedService({ stories: [shown] }, async (k, c) => {
        reached();
        await gate;
        return repo.findOrCreateDailyChallengeAssignment(k, c);
      });

      const run = service.assignDailyChallengeToAllKids();
      await atGate;
      await expect(
        service.setDailyChallenge({
          storyId: adminStory,
          challengeDate: new Date(day.getTime() + NOON),
          wordOfTheDay: 'w',
          meaning: 'm',
        }),
      ).rejects.toThrow(ConflictException);
      release();

      await expect(run).resolves.toEqual({ assigned: 2, failed: 0 });
      expect(await activeOnDay()).toBe(1);
    });
  });

  it('the sweep leaves open assignments of challenges deleted on other days alone', async () => {
    const earlier = await prisma.dailyChallenge.create({
      data: {
        ...content(await createStory()),
        challengeDate: new Date(day.getTime() - 86_400_000),
        isDeleted: true,
        deletedAt: new Date('2025-01-01T00:00:00.000Z'),
      },
    });
    const kept = await prisma.dailyChallengeAssignment.create({
      data: { kidId, challengeId: earlier.id },
    });

    await repo.revokeOpenAssignmentsOnRetiredChallenges(day);

    expect(
      await prisma.dailyChallengeAssignment.findUnique({
        where: { id: kept.id },
      }),
    ).toMatchObject({ isDeleted: false, deletedAt: null });
  });

  it('admin create replaces a hidden challenge on its day and revokes its open work', async () => {
    const hidden = await createStory({ isPublished: false });
    const replacement = await createStory();
    const old = await repo.findOrCreateDailyChallengeForDay(
      day,
      content(hidden),
    );
    await prisma.dailyChallengeAssignment.create({
      data: { kidId, challengeId: old.id },
    });

    const created = await repo.createDailyChallengeForDayIfAbsent(
      day,
      content(replacement),
    );

    expect(created?.storyId).toBe(replacement);
    expect(await activeOnDay()).toBe(1);
    expect(
      await prisma.dailyChallengeAssignment.count({
        where: { kidId, isDeleted: false },
      }),
    ).toBe(0);
  });

  it('admin create still refuses a day whose challenge is visible', async () => {
    const shown = await createStory();
    await repo.findOrCreateDailyChallengeForDay(day, content(shown));

    await expect(
      repo.createDailyChallengeForDayIfAbsent(
        day,
        content(await createStory()),
      ),
    ).resolves.toBeNull();
    expect(await activeOnDay()).toBe(1);
  });

  describe('an assignment written the old way on a retired challenge', () => {
    const retiredWithLegacyRow = async (completed: boolean) => {
      const challenge = await repo.findOrCreateDailyChallengeForDay(
        day,
        content(await createStory({ isPublished: false })),
      );
      await repo.retireDailyChallenge(challenge.id);
      const legacy = await prisma.dailyChallengeAssignment.create({
        data: {
          kidId,
          challengeId: challenge.id,
          completed,
          completedAt: completed ? new Date() : null,
        },
      });
      return { challenge, legacy };
    };

    it('is revoked when open: hidden from history, by-id reads and completion, then swept with the challenge deletion time', async () => {
      const { challenge, legacy } = await retiredWithLegacyRow(false);
      const achievements = new AchievementAssignments(prisma);

      expect(await repo.findDailyChallengeAssignmentsForKid(kidId)).toEqual([]);
      expect(await repo.findDailyChallengeAssignmentById(legacy.id)).toBeNull();
      await expect(
        repo.updateDailyChallengeAssignment(legacy.id, {
          completed: true,
          completedAt: new Date(),
        }),
      ).rejects.toThrow();
      expect(
        await achievements.findFirstByKidAndChallenge(kidId, challenge.id),
      ).toBeNull();
      expect(await achievements.markCompleted(kidId, challenge.id)).toEqual({
        count: 0,
      });

      await repo.revokeOpenAssignmentsOnRetiredChallenges(day);

      const [row, retired] = await Promise.all([
        prisma.dailyChallengeAssignment.findUnique({
          where: { id: legacy.id },
        }),
        prisma.dailyChallenge.findUnique({ where: { id: challenge.id } }),
      ]);
      expect(row?.isDeleted).toBe(true);
      expect(row?.deletedAt).toEqual(retired?.deletedAt);
    });

    it('stays in history when completed', async () => {
      const { legacy } = await retiredWithLegacyRow(true);

      await repo.revokeOpenAssignmentsOnRetiredChallenges(day);

      expect(
        (await repo.findDailyChallengeAssignmentsForKid(kidId)).map(
          (a) => a.id,
        ),
      ).toEqual([legacy.id]);
      expect(
        await repo.findDailyChallengeAssignmentById(legacy.id),
      ).not.toBeNull();
    });
  });

  it('finds a challenge by its UTC day whatever time it was stored at', async () => {
    const storyId = await createStory();
    await prisma.dailyChallenge.create({
      data: {
        ...content(storyId),
        challengeDate: new Date(day.getTime() + 55_800_000),
      },
    });

    const found = await repo.findDailyChallengesByDate(day);

    expect(found.map((row) => row.storyId)).toEqual([storyId]);
    expect(
      await repo.findDailyChallengesByDate(
        new Date(day.getTime() - 86_400_000),
      ),
    ).toEqual([]);
    expect(
      await repo.findDailyChallengesByDate(
        new Date(day.getTime() + 86_400_000),
      ),
    ).toEqual([]);
  });

  it('ignores challenges scheduled after the generation day when computing last use', async () => {
    const scheduled = await createStory();
    const used = await createStory();
    await prisma.dailyChallenge.create({
      data: {
        ...content(scheduled),
        challengeDate: new Date(day.getTime() + 7 * 86_400_000),
      },
    });
    await prisma.dailyChallenge.create({
      data: {
        ...content(used),
        challengeDate: new Date(day.getTime() - 86_400_000),
      },
    });

    const lastUse = await repo.findDailyChallengeStoryLastUse(day);
    const mine = lastUse.filter((row) =>
      [scheduled, used].includes(row.storyId),
    );

    expect(mine).toEqual([
      {
        storyId: used,
        lastUsedAt: new Date(day.getTime() - 86_400_000),
      },
    ]);
  });

  describe('soft-deleted assignments are invisible to completion and counts', () => {
    let deletedId: string;
    const completedAt = new Date();

    beforeEach(async () => {
      const challenge = await repo.findOrCreateDailyChallengeForDay(
        day,
        content(await createStory()),
      );
      deletedId = (
        await prisma.dailyChallengeAssignment.create({
          data: {
            kidId,
            challengeId: challenge.id,
            completed: true,
            completedAt,
            isDeleted: true,
          },
        })
      ).id;
    });

    it('cannot be fetched or completed by id', async () => {
      expect(await repo.findDailyChallengeAssignmentById(deletedId)).toBeNull();
      await expect(
        repo.updateDailyChallengeAssignment(deletedId, { completed: false }),
      ).rejects.toThrow();
      expect(
        (
          await prisma.dailyChallengeAssignment.findUnique({
            where: { id: deletedId },
          })
        )?.completed,
      ).toBe(true);
    });

    it('is not counted for achievements or reports', async () => {
      const achievements = new AchievementAssignments(prisma);
      const reports = new ReportAssignments(prisma);
      const hourAgo = new Date(completedAt.getTime() - 3_600_000);
      const hourAhead = new Date(completedAt.getTime() + 3_600_000);

      expect(await achievements.countCompletedForKids([kidId])).toBe(0);
      expect(
        await reports.countCompletedInRange(kidId, hourAgo, hourAhead),
      ).toBe(0);
      expect(await reports.countCompletedSince(kidId, hourAgo)).toBe(0);
    });

    it('is neither found nor re-completed by the badge engine path', async () => {
      const achievements = new AchievementAssignments(prisma);
      const challengeId = (
        await prisma.dailyChallengeAssignment.findUniqueOrThrow({
          where: { id: deletedId },
        })
      ).challengeId;

      expect(
        await achievements.findFirstByKidAndChallenge(kidId, challengeId),
      ).toBeNull();
      expect(await achievements.markCompleted(kidId, challengeId)).toEqual({
        count: 0,
      });
    });
  });
});
