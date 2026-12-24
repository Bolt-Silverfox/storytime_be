import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';

const MIGRATION = join(
  __dirname,
  '../prisma/migrations/20261224000001_daily_challenge_one_per_day/migration.sql',
);
const TABLES = [
  'daily_challenge_dedup_backup',
  'daily_challenge_assignments',
  'daily_challenges',
  'stories',
];

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('daily challenge one-per-day migration (real Postgres)', () => {
  const prisma = new PrismaClient();
  const schema = `mig_dc_${Date.now()}`;
  const q = (table: string) => `"${schema}"."${table}"`;

  const qualify = (sql: string) =>
    TABLES.reduce(
      (out, table) => out.replace(new RegExp(`"${table}"`, 'g'), q(table)),
      sql,
    );

  const statements = (sql: string) =>
    sql
      .split(/;\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean);

  const source = readFileSync(MIGRATION, 'utf8');

  const migrate = async () => {
    const body = source
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');
    for (const stmt of statements(qualify(body))) {
      await prisma.$executeRawUnsafe(stmt);
    }
  };

  const rollback = async () => {
    const body = source
      .split('\n')
      .filter((l) => l.startsWith('-- ROLLBACK: '))
      .map((l) => l.slice('-- ROLLBACK: '.length))
      .join('\n');
    const indexed = body.replace(
      /DROP INDEX IF EXISTS "/g,
      `DROP INDEX IF EXISTS "${schema}"."`,
    );
    for (const stmt of statements(qualify(`${indexed}\n`))) {
      await prisma.$executeRawUnsafe(stmt);
    }
  };

  type Assignment = {
    id: string;
    kidId: string;
    challengeId: string;
    completed: boolean;
    isDeleted: boolean;
  };
  const assignments = () =>
    prisma.$queryRawUnsafe<Assignment[]>(
      `SELECT "id","kidId","challengeId","completed","isDeleted"
       FROM ${q('daily_challenge_assignments')} ORDER BY "id"`,
    );
  const challenges = () =>
    prisma.$queryRawUnsafe<{ id: string; isDeleted: boolean }[]>(
      `SELECT "id","isDeleted" FROM ${q('daily_challenges')} ORDER BY "id"`,
    );

  const day1 = '2026-12-01 00:00:00';
  const day2 = '2026-12-02 00:00:00';

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE ${q('stories')} (
         "id" TEXT PRIMARY KEY,
         "isPublished" BOOLEAN NOT NULL DEFAULT true,
         "isDeleted" BOOLEAN NOT NULL DEFAULT false)`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TABLE ${q('daily_challenges')} (
         "id" TEXT PRIMARY KEY, "storyId" TEXT NOT NULL,
         "challengeDate" TIMESTAMP(3) NOT NULL,
         "wordOfTheDay" TEXT NOT NULL, "meaning" TEXT NOT NULL,
         "isDeleted" BOOLEAN NOT NULL DEFAULT false, "deletedAt" TIMESTAMP(3))`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TABLE ${q('daily_challenge_assignments')} (
         "id" TEXT PRIMARY KEY, "kidId" TEXT NOT NULL, "challengeId" TEXT NOT NULL,
         "completed" BOOLEAN NOT NULL DEFAULT false, "completedAt" TIMESTAMP(3),
         "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
         "isDeleted" BOOLEAN NOT NULL DEFAULT false, "deletedAt" TIMESTAMP(3))`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO ${q('stories')} ("id","isPublished") VALUES
         ('s-pub', true), ('s-pub2', true), ('s-draft', false)`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO ${q('daily_challenges')}
         ("id","storyId","challengeDate","wordOfTheDay","meaning","isDeleted") VALUES
         ('c1','s-pub','${day1}','w','m',false),
         ('c2','s-pub2','${day1}','w','m',false),
         ('c3','s-draft','${day1}','w','m',false),
         ('c4','s-pub','${day2}','w','m',false),
         ('c5','s-pub2','${day1}','w','m',true)`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO ${q('daily_challenge_assignments')}
         ("id","kidId","challengeId","completed","completedAt","assignedAt") VALUES
         ('a1','kidA','c1',false,NULL,'2026-12-01 00:00:01'),
         ('a2','kidA','c2',true,'2026-12-01 09:00:00','2026-12-01 00:00:02'),
         ('a3','kidB','c2',false,NULL,'2026-12-01 00:00:01'),
         ('a4','kidC','c3',false,NULL,'2026-12-01 00:00:01'),
         ('a5','kidD','c1',false,NULL,'2026-12-01 00:00:01'),
         ('a6','kidD','c1',false,NULL,'2026-12-01 00:00:02'),
         ('a7','kidA','c4',false,NULL,'2026-12-02 00:00:01'),
         ('a8','kidE','c5',false,NULL,'2026-12-01 00:00:01')`,
    );
  });

  afterEach(async () => {
    await prisma.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
  });

  afterAll(() => prisma.$disconnect());

  it('keeps one active challenge per day, preferring a published story with the most assignments', async () => {
    await migrate();

    expect(await challenges()).toEqual([
      { id: 'c1', isDeleted: false },
      { id: 'c2', isDeleted: true },
      { id: 'c3', isDeleted: true },
      { id: 'c4', isDeleted: false },
      { id: 'c5', isDeleted: true },
    ]);
  });

  it('keeps exactly one assignment per kid and day, prefers the completed one, and deletes none', async () => {
    await migrate();

    expect(await assignments()).toEqual([
      {
        id: 'a1',
        kidId: 'kidA',
        challengeId: 'c1',
        completed: false,
        isDeleted: true,
      },
      {
        id: 'a2',
        kidId: 'kidA',
        challengeId: 'c1',
        completed: true,
        isDeleted: false,
      },
      {
        id: 'a3',
        kidId: 'kidB',
        challengeId: 'c1',
        completed: false,
        isDeleted: false,
      },
      {
        id: 'a4',
        kidId: 'kidC',
        challengeId: 'c1',
        completed: false,
        isDeleted: false,
      },
      {
        id: 'a5',
        kidId: 'kidD',
        challengeId: 'c1',
        completed: false,
        isDeleted: false,
      },
      {
        id: 'a6',
        kidId: 'kidD',
        challengeId: 'c1',
        completed: false,
        isDeleted: true,
      },
      {
        id: 'a7',
        kidId: 'kidA',
        challengeId: 'c4',
        completed: false,
        isDeleted: false,
      },
      {
        id: 'a8',
        kidId: 'kidE',
        challengeId: 'c5',
        completed: false,
        isDeleted: false,
      },
    ]);
  });

  it('is idempotent', async () => {
    await migrate();
    const once = [await challenges(), await assignments()];
    await migrate();
    expect([await challenges(), await assignments()]).toEqual(once);
  });

  it('rejects a second active challenge on the same day but allows a deleted one', async () => {
    await migrate();

    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO ${q('daily_challenges')} ("id","storyId","challengeDate","wordOfTheDay","meaning")
         VALUES ('c6','s-pub2','2026-12-02 15:30:00','w','m')`,
      ),
    ).rejects.toThrow(/23505/);
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO ${q('daily_challenges')} ("id","storyId","challengeDate","wordOfTheDay","meaning","isDeleted")
         VALUES ('c7','s-pub2','2026-12-02 15:30:00','w','m',true)`,
      ),
    ).resolves.toBe(1);
  });

  it('documented rollback restores every challenge and assignment', async () => {
    const before = [await challenges(), await assignments()];
    await migrate();
    await rollback();
    expect([await challenges(), await assignments()]).toEqual(before);
  });
});
