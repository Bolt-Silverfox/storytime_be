import { Logger } from '@nestjs/common';
import { v2 as cloudinary } from 'cloudinary';
import { OrphanedUploadReconciler } from './orphaned-upload-reconciler.service';
import {
  PENDING_UPLOAD_TAG,
  RESERVATION_CONTEXT_KEY,
  UploadService,
} from './upload.service';

type Row = {
  id: string;
  userId: string;
  publicId: string | null;
  bytes: number;
  pending: boolean;
  resourceType?: string | null;
  createdAt?: Date;
};

type Where = {
  id?: string;
  publicId?: string | null | { not: null };
  pending?: boolean;
  createdAt?: Date | { lt: Date };
};

type Asset = {
  public_id: string;
  resource_type: string;
  created_at: string;
  context?: { custom?: Record<string, string> };
};

const MINUTE = 60_000;
const NOW = Date.parse('2026-11-20T12:00:00Z');
const minutesAgo = (n: number) => new Date(NOW - n * MINUTE).toISOString();

const pointedAt = ({ where }: { where: { OR: { publicId?: string }[] } }) =>
  Promise.resolve([{ publicId: where.OR[0].publicId, url: '' }]);

function fakePrisma() {
  const rows: Row[] = [];
  const matchesPublicId = (r: Row, w: Where) =>
    w.publicId === undefined ||
    (w.publicId !== null && typeof w.publicId === 'object'
      ? r.publicId !== null
      : r.publicId === w.publicId);
  const matchesCreatedAt = (r: Row, w: Where) =>
    w.createdAt === undefined ||
    (w.createdAt instanceof Date
      ? r.createdAt?.getTime() === w.createdAt.getTime()
      : (r.createdAt?.getTime() ?? 0) < w.createdAt.lt.getTime());
  const matches = (r: Row, w: Where) =>
    (w.id === undefined || r.id === w.id) &&
    matchesPublicId(r, w) &&
    (w.pending === undefined || r.pending === w.pending) &&
    matchesCreatedAt(r, w);
  return {
    rows,
    avatar: { findMany: jest.fn().mockResolvedValue([]) },
    voice: { findMany: jest.fn().mockResolvedValue([]) },
    story: { findMany: jest.fn().mockResolvedValue([]) },
    userUpload: {
      findFirst: jest.fn(({ where }: { where: Where }) =>
        Promise.resolve(rows.find((r) => matches(r, where)) ?? null),
      ),
      findMany: jest.fn(({ where, take }: { where: Where; take: number }) =>
        Promise.resolve(
          rows
            .filter((r) => matches(r, where))
            .sort(
              (a, b) =>
                (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0),
            )
            .slice(0, take)
            .map((r) => ({ ...r })),
        ),
      ),
      updateMany: jest.fn(
        ({ where, data }: { where: Where; data: Partial<Row> }) => {
          const hit = rows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return Promise.resolve({ count: hit.length });
        },
      ),
      deleteMany: jest.fn(({ where }: { where: Where }) => {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i], where)) rows.splice(i, 1);
        }
        return Promise.resolve({ count: before - rows.length });
      }),
    },
  };
}

describe('OrphanedUploadReconciler', () => {
  let prisma: ReturnType<typeof fakePrisma>;
  let reconciler: OrphanedUploadReconciler;
  let list: jest.SpyInstance;
  let destroy: jest.SpyInstance;
  let removeTag: jest.SpyInstance;
  let tagged: Asset[];

  const asset = (
    publicId: string,
    ageMinutes: number,
    reservationId?: string,
    resourceType = 'image',
  ): Asset => ({
    public_id: publicId,
    resource_type: resourceType,
    created_at: minutesAgo(ageMinutes),
    context: reservationId
      ? { custom: { [RESERVATION_CONTEXT_KEY]: reservationId } }
      : undefined,
  });

  beforeEach(() => {
    prisma = fakePrisma();
    reconciler = new OrphanedUploadReconciler(
      prisma as never,
      new UploadService(prisma as never),
    );
    tagged = [];
    list = jest.spyOn(cloudinary.api, 'resources_by_tag').mockImplementation(((
      _tag: string,
      opts: { resource_type: string },
    ) =>
      Promise.resolve({
        resources: tagged.filter((a) => a.resource_type === opts.resource_type),
      })) as never);
    destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });
    removeTag = jest
      .spyOn(cloudinary.uploader, 'remove_tag')
      .mockResolvedValue({});
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('destroys a pending-tagged asset that no upload row records', async () => {
    tagged.push(asset('orphan', 45, 'reaped'));

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).toHaveBeenCalledWith('orphan', { resource_type: 'image' });
    expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 0 });
  });

  it('releases the reservation left pending by the failed upload', async () => {
    prisma.rows.push(
      { id: 'res1', userId: 'u1', publicId: null, bytes: 5, pending: true },
      { id: 'other', userId: 'u1', publicId: 'kept', bytes: 7, pending: false },
    );
    tagged.push(asset('orphan', 45, 'res1'));

    await reconciler.reconcile(NOW);

    expect(prisma.rows.map((r) => r.id)).toEqual(['other']);
  });

  it('asks Cloudinary for the pending tag in every resource type', async () => {
    tagged.push(asset('clip', 45, undefined, 'video'));
    tagged.push(asset('doc', 45, undefined, 'raw'));

    await reconciler.reconcile(NOW);

    expect(list.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      PENDING_UPLOAD_TAG,
      PENDING_UPLOAD_TAG,
      PENDING_UPLOAD_TAG,
    ]);
    expect(destroy).toHaveBeenCalledWith('clip', { resource_type: 'video' });
    expect(destroy).toHaveBeenCalledWith('doc', { resource_type: 'raw' });
  });

  it('leaves an asset alone while its upload may still be in flight', async () => {
    tagged.push(asset('fresh', 29, 'res1'));

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).not.toHaveBeenCalled();
    expect(removeTag).not.toHaveBeenCalled();
    expect(summary).toEqual({ destroyed: 0, cleared: 0, kept: 0, failed: 0 });
  });

  it('clears the tag from a recorded asset instead of destroying it', async () => {
    prisma.rows.push({
      id: 'res1',
      userId: 'u1',
      publicId: 'recorded',
      bytes: 5,
      pending: false,
    });
    tagged.push(asset('recorded', 45, 'res1', 'video'));

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).not.toHaveBeenCalled();
    expect(removeTag).toHaveBeenCalledWith(PENDING_UPLOAD_TAG, ['recorded'], {
      resource_type: 'video',
    });
    expect(prisma.rows).toHaveLength(1);
    expect(summary).toEqual({ destroyed: 0, cleared: 1, kept: 0, failed: 0 });
  });

  it('destroys nothing when the database cannot be read', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    prisma.userUpload.findFirst.mockRejectedValue(new Error('db down'));
    prisma.userUpload.deleteMany.mockRejectedValue(new Error('db down'));
    tagged.push(asset('unknown', 45, 'res1'));
    tagged.push(asset('untracked', 45));

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).not.toHaveBeenCalled();
    expect(removeTag).not.toHaveBeenCalled();
    expect(summary).toEqual({ destroyed: 0, cleared: 0, kept: 0, failed: 2 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('unknown'));
  });

  it('keeps an unrecorded asset that an avatar still points at', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    prisma.avatar.findMany.mockImplementation(pointedAt);
    prisma.rows.push({
      id: 'res1',
      userId: 'u1',
      publicId: null,
      bytes: 5,
      pending: true,
    });
    tagged.push(asset('in-use', 45, 'res1'));

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).not.toHaveBeenCalled();
    expect(summary).toEqual({ destroyed: 0, cleared: 0, kept: 1, failed: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('in-use'));
  });

  it('counts an asset Cloudinary no longer has as destroyed', async () => {
    destroy.mockResolvedValue({ result: 'not found' });
    prisma.rows.push({
      id: 'res1',
      userId: 'u1',
      publicId: null,
      bytes: 5,
      pending: true,
    });
    tagged.push(asset('gone', 45, 'res1'));

    const summary = await reconciler.reconcile(NOW);

    expect(prisma.rows).toHaveLength(0);
    expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 0 });
  });

  it('carries on with the remaining assets when one destroy fails', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    destroy
      .mockRejectedValueOnce(new Error('cloudinary 500'))
      .mockResolvedValueOnce({ result: 'ok' });
    tagged.push(asset('stuck', 45, 'res1'), asset('orphan', 45, 'res2'));

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).toHaveBeenCalledWith('orphan', { resource_type: 'image' });
    expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 1 });
  });

  it('releases the reservation before it looks for a record, so a late finalise cannot commit behind the lookup', async () => {
    prisma.rows.push({
      id: 'res1',
      userId: 'u1',
      publicId: null,
      bytes: 5,
      pending: true,
    });
    let reservationAtLookup: Row | undefined;
    const lookup = prisma.userUpload.findFirst.getMockImplementation()!;
    prisma.userUpload.findFirst.mockImplementation((args) => {
      reservationAtLookup = prisma.rows.find((r) => r.id === 'res1');
      return lookup(args);
    });
    tagged.push(asset('orphan', 45, 'res1'));

    await reconciler.reconcile(NOW);

    expect(prisma.userUpload.findFirst).toHaveBeenCalled();
    expect(reservationAtLookup).toBeUndefined();
  });

  it('follows the listing cursor past a page of assets it keeps', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    prisma.avatar.findMany.mockImplementationOnce(pointedAt);
    list.mockImplementation(((
      _tag: string,
      opts: { resource_type: string; next_cursor?: string },
    ) => {
      if (opts.resource_type !== 'image') {
        return Promise.resolve({ resources: [] });
      }
      return Promise.resolve(
        opts.next_cursor === 'page2'
          ? { resources: [asset('orphan', 45)] }
          : { resources: [asset('in-use', 45)], next_cursor: 'page2' },
      );
    }) as never);

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).toHaveBeenCalledWith('orphan', { resource_type: 'image' });
    expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 1, failed: 0 });
  });

  it('settles the pages it fetched when a later page cannot be listed', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    list.mockImplementation(((
      _tag: string,
      opts: { resource_type: string; next_cursor?: string },
    ) => {
      if (opts.resource_type !== 'image') {
        return Promise.resolve({ resources: [] });
      }
      return opts.next_cursor === 'page2'
        ? Promise.reject(new Error('rate limited'))
        : Promise.resolve({
            resources: [asset('orphan', 45)],
            next_cursor: 'page2',
          });
    }) as never);

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).toHaveBeenCalledWith('orphan', { resource_type: 'image' });
    expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 0 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('image'));
  });

  it('still reconciles the other resource types when one cannot be listed', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    list.mockImplementation(((_tag: string, opts: { resource_type: string }) =>
      opts.resource_type === 'image'
        ? Promise.reject(new Error('rate limited'))
        : Promise.resolve({
            resources: tagged.filter(
              (a) => a.resource_type === opts.resource_type,
            ),
          })) as never);
    tagged.push(asset('clip', 45, undefined, 'video'));

    const summary = await reconciler.reconcile(NOW);

    expect(destroy).toHaveBeenCalledWith('clip', { resource_type: 'video' });
    expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 0 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('image'));
  });

  it('does not release a reservation that has since been recorded for another asset', async () => {
    prisma.rows.push({
      id: 'res1',
      userId: 'u1',
      publicId: 'newer',
      bytes: 5,
      pending: false,
    });
    tagged.push(asset('orphan', 45, 'res1'));

    await reconciler.reconcile(NOW);

    expect(destroy).toHaveBeenCalledWith('orphan', { resource_type: 'image' });
    expect(prisma.rows).toHaveLength(1);
  });

  it('survives a scheduled run in which Cloudinary cannot be listed', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    list.mockRejectedValue(new Error('rate limited'));

    await expect(reconciler.reconcileOnSchedule()).resolves.toBeUndefined();

    expect(destroy).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('rate limited'));
  });
  describe('uploads owed a deletion', () => {
    const owed = (id: string, ageMinutes: number): Row => ({
      id,
      userId: 'u1',
      publicId: `asset-${id}`,
      resourceType: 'video',
      bytes: 5,
      pending: true,
      createdAt: new Date(NOW - ageMinutes * MINUTE),
    });

    it('destroys an owed upload older than an hour and drops its row', async () => {
      prisma.rows.push(owed('o1', 61));

      const summary = await reconciler.reconcile(NOW);

      expect(destroy).toHaveBeenCalledWith('asset-o1', {
        resource_type: 'video',
      });
      expect(prisma.rows).toHaveLength(0);
      expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 0 });
    });

    it('keeps the owed row of a tagged asset that is still in use', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      prisma.avatar.findMany.mockImplementation(pointedAt);
      prisma.rows.push(owed('o1', 30));
      tagged.push(asset('asset-o1', 45, 'o1'));

      await reconciler.reconcile(NOW);

      expect(destroy).not.toHaveBeenCalled();
      expect(prisma.rows).toEqual([expect.objectContaining({ id: 'o1' })]);
    });

    it('leaves an owed upload younger than an hour alone', async () => {
      prisma.rows.push(owed('o1', 59));

      const summary = await reconciler.reconcile(NOW);

      expect(destroy).not.toHaveBeenCalled();
      expect(prisma.rows).toHaveLength(1);
      expect(summary).toEqual({ destroyed: 0, cleared: 0, kept: 0, failed: 0 });
    });

    it('records an owed upload again instead of destroying it while something points at it', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      prisma.avatar.findMany.mockImplementation(pointedAt);
      prisma.rows.push(owed('o1', 61));

      const summary = await reconciler.reconcile(NOW);

      expect(destroy).not.toHaveBeenCalled();
      expect(prisma.rows).toEqual([
        expect.objectContaining({ id: 'o1', pending: false }),
      ]);
      expect(summary).toEqual({ destroyed: 0, cleared: 0, kept: 1, failed: 0 });
    });

    it('checks for use only after it has claimed the row', async () => {
      prisma.rows.push(owed('o1', 61));
      let claimedAtCheck: boolean | undefined;
      prisma.avatar.findMany.mockImplementation(() => {
        claimedAtCheck = prisma.rows[0].createdAt?.getTime() === NOW;
        return Promise.resolve([]);
      });

      await reconciler.reconcile(NOW);

      expect(claimedAtCheck).toBe(true);
    });

    it('counts an owed asset Cloudinary no longer has as destroyed', async () => {
      destroy.mockResolvedValue({ result: 'not found' });
      prisma.rows.push(owed('o1', 61));

      const summary = await reconciler.reconcile(NOW);

      expect(prisma.rows).toHaveLength(0);
      expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 0 });
    });

    it('keeps the row for a later run when the destroy fails, and carries on', async () => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      destroy
        .mockResolvedValueOnce({ result: 'error' })
        .mockResolvedValueOnce({ result: 'ok' });
      prisma.rows.push(owed('o1', 62), owed('o2', 61));

      const summary = await reconciler.reconcile(NOW);

      expect(prisma.rows).toEqual([
        expect.objectContaining({
          id: 'o1',
          pending: true,
          createdAt: new Date(NOW),
        }),
      ]);
      expect(summary).toEqual({ destroyed: 1, cleared: 0, kept: 0, failed: 1 });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('asset-o1'));
    });

    it('skips an owed upload another instance claimed first', async () => {
      prisma.rows.push(owed('o1', 61));
      prisma.userUpload.updateMany.mockResolvedValueOnce({ count: 0 });

      const summary = await reconciler.reconcile(NOW);

      expect(destroy).not.toHaveBeenCalled();
      expect(prisma.rows).toHaveLength(1);
      expect(summary).toEqual({ destroyed: 0, cleared: 0, kept: 0, failed: 0 });
    });

    it('destroys at most 50 owed uploads in one run', async () => {
      for (let i = 0; i < 51; i++) prisma.rows.push(owed(`o${i}`, 61 + i));

      await reconciler.reconcile(NOW);

      expect(destroy).toHaveBeenCalledTimes(50);
      expect(destroy).not.toHaveBeenCalledWith('asset-o0', expect.anything());
    });

    it('still settles tagged assets when the owed rows cannot be read', async () => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      prisma.userUpload.findMany.mockRejectedValue(new Error('db down'));
      tagged.push(asset('orphan', 45));

      await expect(reconciler.reconcile(NOW)).resolves.toEqual({
        destroyed: 1,
        cleared: 0,
        kept: 0,
        failed: 0,
      });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'));
    });
  });
});
