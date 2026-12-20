import { PrismaStoryProgressRepository } from './prisma-story-progress.repository';

type Row = {
  id: string;
  kidId: string;
  userId: string;
  progress: number;
  completed: boolean;
  isDeleted: boolean;
  lastAccessed: Date;
  story: { isDeleted: boolean; isPublished: boolean };
};
type Where = Record<string, unknown>;
type OrderBy = Record<string, 'asc' | 'desc'>[];

function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Where[]).some((w) => matches(row, w));
    if (key === 'AND') return (cond as Where[]).every((w) => matches(row, w));
    const value = row[key];
    if (key === 'story') {
      return matches(value as Record<string, unknown>, cond as Where);
    }
    if (cond instanceof Date) {
      return (value as Date).getTime() === cond.getTime();
    }
    if (cond !== null && typeof cond === 'object') {
      return Object.entries(cond).every(([op, operand]) => {
        if (op === 'gt') return (value as number) > (operand as number);
        if (op === 'lt') return (value as number) < (operand as number);
        if (op === 'gte') return (value as number) >= (operand as number);
        if (op === 'lte') return (value as number) <= (operand as number);
        throw new Error(`fake prisma: unsupported operator ${op}`);
      });
    }
    return value === cond;
  });
}

function compare(a: Row, b: Row, orderBy: OrderBy): number {
  for (const entry of orderBy) {
    const [field, dir] = Object.entries(entry)[0];
    const x = a[field as keyof Row] as number | string | Date;
    const y = b[field as keyof Row] as number | string | Date;
    if (x < y) return dir === 'asc' ? -1 : 1;
    if (x > y) return dir === 'asc' ? 1 : -1;
  }
  return 0;
}

// Prisma resolves a cursor row without the where filter, inclusively, and applies skip after filtering.
function fakeModel(rows: Row[]) {
  return {
    findMany: jest.fn(
      (args: {
        where: Where;
        orderBy: OrderBy;
        take?: number;
        skip?: number;
        cursor?: { id: string };
      }) => {
        let candidates = rows;
        if (args.cursor) {
          const anchor = rows.find((r) => r.id === args.cursor!.id);
          if (!anchor) return Promise.resolve([]);
          candidates = rows.filter(
            (r) => compare(r, anchor, args.orderBy) >= 0,
          );
        }
        const result = candidates
          .filter((r) => matches(r, args.where))
          .sort((a, b) => compare(a, b, args.orderBy))
          .slice(args.skip ?? 0);
        return Promise.resolve(
          args.take === undefined ? result : result.slice(0, args.take),
        );
      },
    ),
    findFirst: jest.fn((args: { where: Where }) =>
      Promise.resolve(rows.find((r) => matches(r, args.where)) ?? null),
    ),
  };
}

const t0 = new Date('2026-12-01T10:00:00.000Z');
const minutesBefore = (m: number) => new Date(t0.getTime() - m * 60_000);

const methods = [
  {
    name: 'findContinueReadingProgress',
    model: 'storyProgress',
    owner: 'kid1',
    state: { progress: 40, completed: false },
    run: (repo: PrismaStoryProgressRepository, owner: string, opts: object) =>
      repo.findContinueReadingProgress(owner, opts),
  },
  {
    name: 'findCompletedProgress',
    model: 'storyProgress',
    owner: 'kid1',
    state: { progress: 100, completed: true },
    run: (repo: PrismaStoryProgressRepository, owner: string, opts: object) =>
      repo.findCompletedProgress(owner, opts),
  },
  {
    name: 'findUserContinueReadingProgress',
    model: 'userStoryProgress',
    owner: 'user1',
    state: { progress: 40, completed: false },
    run: (repo: PrismaStoryProgressRepository, owner: string, opts: object) =>
      repo.findUserContinueReadingProgress(owner, opts),
  },
  {
    name: 'findUserCompletedProgress',
    model: 'userStoryProgress',
    owner: 'user1',
    state: { progress: 100, completed: true },
    run: (repo: PrismaStoryProgressRepository, owner: string, opts: object) =>
      repo.findUserCompletedProgress(owner, opts),
  },
];

describe.each(methods)(
  '$name cursor paging',
  ({ model, owner, state, run }) => {
    let rows: Row[];
    let repo: PrismaStoryProgressRepository;

    const row = (id: string, lastAccessed: Date, ownerId = owner): Row => ({
      id,
      kidId: ownerId,
      userId: ownerId,
      ...state,
      isDeleted: false,
      lastAccessed,
      story: { isDeleted: false, isPublished: true },
    });
    const byId = (id: string) => rows.find((r) => r.id === id)!;
    const ids = (result: { id: string }[]) => result.map((r) => r.id);

    beforeEach(() => {
      rows = [
        row('a', minutesBefore(1)),
        row('b', minutesBefore(2)),
        row('c', minutesBefore(3)),
      ];
      repo = new PrismaStoryProgressRepository({
        [model]: fakeModel(rows),
      } as never);
    });

    it('returns the first page in lastAccessed order', async () => {
      expect(ids(await run(repo, owner, { take: 2 }))).toEqual(['a', 'b']);
    });

    it('continues after the cursor row', async () => {
      expect(ids(await run(repo, owner, { take: 2, cursor: 'a' }))).toEqual([
        'b',
        'c',
      ]);
    });

    it('keeps the next row when the cursor story was unpublished', async () => {
      expect(ids(await run(repo, owner, { take: 2 }))).toEqual(['a', 'b']);
      byId('a').story.isPublished = false;
      expect(ids(await run(repo, owner, { take: 2, cursor: 'a' }))).toEqual([
        'b',
        'c',
      ]);
    });

    it('keeps the next row when the cursor story was deleted', async () => {
      byId('a').story.isDeleted = true;
      expect(ids(await run(repo, owner, { take: 2, cursor: 'a' }))).toEqual([
        'b',
        'c',
      ]);
    });

    it('keeps the next row when the cursor progress row was soft-deleted', async () => {
      byId('a').isDeleted = true;
      expect(ids(await run(repo, owner, { take: 2, cursor: 'a' }))).toEqual([
        'b',
        'c',
      ]);
    });

    it('breaks lastAccessed ties by ascending id without repeating rows', async () => {
      byId('b').lastAccessed = byId('a').lastAccessed;
      expect(ids(await run(repo, owner, { take: 2, cursor: 'a' }))).toEqual([
        'b',
        'c',
      ]);
      expect(ids(await run(repo, owner, { take: 2, cursor: 'b' }))).toEqual([
        'c',
      ]);
    });

    it('returns an empty page when the cursor row no longer exists', async () => {
      expect(await run(repo, owner, { take: 2, cursor: 'gone' })).toEqual([]);
    });

    it("returns an empty page for another owner's cursor", async () => {
      rows.push(row('x', minutesBefore(1.5), 'someone-else'));
      expect(await run(repo, owner, { take: 2, cursor: 'x' })).toEqual([]);
    });
  },
);
