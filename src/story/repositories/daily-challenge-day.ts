import { DailyChallenge, Prisma } from '@prisma/client';

export const DAY_MS = 24 * 60 * 60 * 1000;

export type DailyChallengeStory = {
  id: string;
  title: string;
  description: string | null;
};

const asDate = (day: Date) => day.toISOString().slice(0, 10);

export class DailyChallengeDay {
  private constructor(
    private readonly tx: Prisma.TransactionClient,
    private readonly day: Date,
  ) {}

  static async lock(
    tx: Prisma.TransactionClient,
    day: Date,
  ): Promise<DailyChallengeDay> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`daily-challenge-day:${asDate(day)}`}))`;
    return new DailyChallengeDay(tx, day);
  }

  findActiveChallenges() {
    return this.tx.dailyChallenge.findMany({
      where: {
        challengeDate: {
          gte: this.day,
          lt: new Date(this.day.getTime() + DAY_MS),
        },
        isDeleted: false,
      },
      include: { story: { select: { isPublished: true, isDeleted: true } } },
      orderBy: [{ challengeDate: 'asc' }, { id: 'asc' }],
    });
  }

  async retireIfHidden(challengeId: string): Promise<void> {
    const [story] = await this.tx.$queryRaw<{ visible: boolean }[]>`
      SELECT "isPublished" AND NOT "isDeleted" AS visible FROM "stories"
      WHERE "id" = (SELECT "storyId" FROM "daily_challenges" WHERE "id" = ${challengeId})
      FOR SHARE`;
    if (!story || story.visible) return;
    await this.tx.dailyChallenge.updateMany({
      where: { id: challengeId, isDeleted: false },
      data: { isDeleted: true, deletedAt: new Date() },
    });
  }

  revokeOpenAssignmentsOnRetiredChallenges(): Promise<number> {
    return this.tx.$executeRaw`
      UPDATE "daily_challenge_assignments" a
      SET "isDeleted" = true, "deletedAt" = c."deletedAt"
      FROM "daily_challenges" c
      WHERE c."id" = a."challengeId" AND c."isDeleted"
        AND c."challengeDate"::date = ${asDate(this.day)}::date
        AND NOT a."isDeleted" AND NOT a."completed"`;
  }

  async findNextStory(): Promise<DailyChallengeStory | null> {
    const [story] = await this.tx.$queryRaw<DailyChallengeStory[]>`
      SELECT s."id", s."title", s."description"
      FROM "stories" s
      LEFT JOIN "daily_challenges" c
        ON c."storyId" = s."id" AND c."challengeDate"::date <= ${asDate(this.day)}::date
      WHERE s."isPublished" AND NOT s."isDeleted"
      GROUP BY s."id"
      ORDER BY s."ageMin", max(c."challengeDate") NULLS FIRST, s."id"
      LIMIT 1`;
    return story ?? null;
  }

  createChallenge(
    data: Prisma.DailyChallengeUncheckedCreateInput,
  ): Promise<DailyChallenge> {
    return this.tx.dailyChallenge.create({ data });
  }

  assignToKidsWithoutVisibleChallenge(challengeId: string): Promise<number> {
    return this.tx.$executeRaw`
      INSERT INTO "daily_challenge_assignments" ("id", "kidId", "challengeId", "assignedAt")
      SELECT gen_random_uuid()::text, k."id", ${challengeId}, now() AT TIME ZONE 'UTC'
      FROM "kids" k
      WHERE ${this.kidHasNoVisibleChallenge()}
      FOR KEY SHARE OF k`;
  }

  async countKidsWithoutVisibleChallenge(): Promise<number> {
    const [{ count }] = await this.tx.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM "kids" k
      WHERE ${this.kidHasNoVisibleChallenge()}`;
    return count;
  }

  private kidHasNoVisibleChallenge() {
    return Prisma.sql`NOT k."isDeleted" AND NOT EXISTS (
      SELECT 1 FROM "daily_challenge_assignments" a
      JOIN "daily_challenges" c ON c."id" = a."challengeId"
      JOIN "stories" s ON s."id" = c."storyId"
      WHERE a."kidId" = k."id" AND NOT a."isDeleted"
        AND c."challengeDate"::date = ${asDate(this.day)}::date AND NOT c."isDeleted"
        AND s."isPublished" AND NOT s."isDeleted")`;
  }
}
