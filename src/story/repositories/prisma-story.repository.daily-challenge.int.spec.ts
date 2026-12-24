import { randomInt, randomUUID } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import {
  clientWithConnections,
  createLockObserver,
  untilBlockedByOrSettled,
} from '@/shared/testing/lock-observer';
import { PrismaStoryRepository } from './prisma-story.repository';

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
    await prisma.dailyChallengeAssignment.deleteMany({ where: { kidId } });
    await prisma.dailyChallenge.deleteMany({
      where: { storyId: { in: storyIds } },
    });
    await prisma.story.deleteMany({ where: { id: { in: storyIds } } });
    await prisma.user.deleteMany({ where: { id: userId } });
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

    expect(results.filter((r) => r.created)).toHaveLength(1);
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
    const { assignment: kept } =
      await repo.findOrCreateDailyChallengeAssignment(kidId, challenge.id);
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
});
