import { PayloadTooLargeException } from '@nestjs/common';
import { SessionRevokedError } from '@/prisma/live-session';
import { PassThrough } from 'stream';
import { v2 as cloudinary } from 'cloudinary';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  RESERVATION_CONTEXT_KEY,
  UploadService,
  uploadOwner,
} from './upload.service';
import { OrphanedUploadReconciler } from './orphaned-upload-reconciler.service';

jest.mock('@/shared/constants/upload.constants', () => ({
  ...jest.requireActual('@/shared/constants/upload.constants'),
  MAX_USER_UPLOAD_BYTES: 200 * 1024 * 1024,
}));

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('user_uploads (real Postgres)', () => {
  const MB = 1024 * 1024;
  const prisma = new PrismaService();
  const raw = new PrismaClient();
  const service = new UploadService(prisma);
  const tag = `upl_${Date.now()}`;
  let userId: string;
  let counter = 0;

  const file = (size: number) =>
    ({ buffer: Buffer.from('x'), size }) as Express.Multer.File;

  beforeEach(async () => {
    const user = await raw.user.create({
      data: { email: `${tag}_${counter++}@example.com`, passwordHash: 'x' },
    });
    userId = user.id;
    jest.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation(((
      _o: unknown,
      cb: (e: unknown, r?: unknown) => void,
    ) => {
      const stream = new PassThrough();
      stream.on('finish', () =>
        setTimeout(
          () =>
            cb(undefined, {
              public_id: `${tag}_${Math.random()}`,
              secure_url: 'u',
              bytes: 120 * MB,
            }),
          50,
        ),
      );
      stream.resume();
      return stream;
    }) as never);
    jest.spyOn(cloudinary.uploader, 'remove_tag').mockResolvedValue({});
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  it('lets only one of two parallel uploads past the cap', async () => {
    const owner = { userId };
    const results = await Promise.allSettled([
      service.uploadImage(file(120 * MB), 'avatars', owner),
      service.uploadImage(file(120 * MB), 'avatars', owner),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(
      PayloadTooLargeException,
    );
    expect(await raw.userUpload.count({ where: { userId } })).toBe(1);
  });

  it('frees space on delete so the next upload fits again', async () => {
    const owner = { userId };
    const first = await service.uploadImage(file(120 * MB), 'avatars', owner);
    await expect(
      service.uploadImage(file(120 * MB), 'avatars', owner),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });
    await service.deleteImage(first.public_id);
    await service.uploadImage(file(120 * MB), 'avatars', owner);
    expect(await raw.userUpload.count({ where: { userId } })).toBe(1);
  });

  it('sweeps a stale pending reservation but honours a fresh one', async () => {
    const owner = { userId };
    await raw.userUpload.create({
      data: { userId, bytes: 150 * MB, pending: true },
    });
    await expect(
      service.uploadImage(file(120 * MB), 'avatars', owner),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    await raw.userUpload.updateMany({
      where: { userId },
      data: { createdAt: new Date(Date.now() - 16 * 60_000) },
    });
    await service.uploadImage(file(120 * MB), 'avatars', owner);
    expect(await raw.userUpload.count({ where: { userId } })).toBe(1);
    expect(
      await raw.userUpload.count({ where: { userId, pending: true } }),
    ).toBe(0);
  });

  it('keeps an upload owed for deletion, still charged, when Cloudinary refuses the destroy', async () => {
    const owner = { userId };
    const uploaded = await service.uploadImage(
      file(120 * MB),
      'avatars',
      owner,
    );
    jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'error' });
    const before = Date.now();

    await expect(service.deleteImage(uploaded.public_id)).rejects.toThrow();

    const row = await raw.userUpload.findUniqueOrThrow({
      where: { publicId: uploaded.public_id },
    });
    expect(row.pending).toBe(true);
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    await expect(
      service.uploadImage(file(120 * MB), 'avatars', owner),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it('does not sweep an owed upload with the stale reservations', async () => {
    await raw.userUpload.create({
      data: {
        userId,
        publicId: `${tag}_owed_${counter}`,
        resourceType: 'image',
        bytes: 150 * MB,
        pending: true,
        createdAt: new Date(Date.now() - 2 * 60 * 60_000),
      },
    });

    await expect(
      service.uploadImage(file(120 * MB), 'avatars', { userId }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(await raw.userUpload.count({ where: { userId } })).toBe(1);
  });

  it('lets only one of two reconcilers destroy an owed upload', async () => {
    const publicId = `${tag}_owed_${counter}`;
    await raw.userUpload.create({
      data: {
        userId,
        publicId,
        resourceType: 'image',
        bytes: MB,
        pending: true,
        createdAt: new Date(Date.now() - 2 * 60 * 60_000),
      },
    });
    jest
      .spyOn(cloudinary.api, 'resources_by_tag')
      .mockResolvedValue({ resources: [] } as never);
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });
    const reconciler = () => new OrphanedUploadReconciler(prisma, service);

    await Promise.all([reconciler().reconcile(), reconciler().reconcile()]);

    expect(destroy.mock.calls.filter((c) => c[0] === publicId)).toHaveLength(1);
    expect(await raw.userUpload.count({ where: { publicId } })).toBe(0);
  });

  it('retries the sample of a deleted voice whose first destroy failed', async () => {
    const publicId = `${tag}_sample_${counter}`;
    await raw.voice.create({
      data: {
        userId,
        name: 'Dad',
        type: 'uploaded',
        url: `https://res.cloudinary.com/x/video/upload/${publicId}.mp3`,
        publicId,
        isDeleted: true,
        deletedAt: new Date(),
      },
    });
    await raw.userUpload.create({
      data: { userId, publicId, resourceType: 'video', bytes: MB },
    });
    jest
      .spyOn(cloudinary.api, 'resources_by_tag')
      .mockResolvedValue({ resources: [] } as never);
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValueOnce({ result: 'error' })
      .mockResolvedValue({ result: 'ok' });
    await expect(service.releaseRecorded(publicId, userId)).rejects.toThrow();
    const bystander = `${tag}_fresh_${counter}`;
    await raw.userUpload.create({
      data: { userId, publicId: bystander, bytes: MB, pending: true },
    });

    await raw.userUpload.update({
      where: { publicId },
      data: { createdAt: new Date(Date.now() - 2 * 60 * 60_000) },
    });

    await new OrphanedUploadReconciler(prisma, service).reconcile();

    expect(destroy).toHaveBeenLastCalledWith(publicId, {
      resource_type: 'video',
    });
    expect(await raw.userUpload.count({ where: { publicId } })).toBe(0);
    expect(destroy).not.toHaveBeenCalledWith(bystander, expect.anything());
    expect(destroy).not.toHaveBeenCalledWith(bystander);
    expect(await raw.userUpload.count({ where: { publicId: bystander } })).toBe(
      1,
    );
  });

  it('leaves a still-tagged owed upload to the owed pass, which destroys it once and drops its row', async () => {
    const publicId = `${tag}_tagged_${counter}`;
    const row = await raw.userUpload.create({
      data: {
        userId,
        publicId,
        resourceType: 'image',
        bytes: MB,
        pending: true,
        createdAt: new Date(Date.now() - 2 * 60 * 60_000),
      },
    });
    jest.spyOn(cloudinary.api, 'resources_by_tag').mockImplementation(((
      _tag: string,
      opts: { resource_type: string },
    ) =>
      Promise.resolve({
        resources:
          opts.resource_type === 'image'
            ? [
                {
                  public_id: publicId,
                  resource_type: 'image',
                  created_at: new Date(
                    Date.now() - 3 * 60 * 60_000,
                  ).toISOString(),
                  context: { custom: { [RESERVATION_CONTEXT_KEY]: row.id } },
                },
              ]
            : [],
      })) as never);
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });

    await new OrphanedUploadReconciler(prisma, service).reconcile();

    expect(destroy.mock.calls.filter((c) => c[0] === publicId)).toHaveLength(1);
    expect(await raw.userUpload.count({ where: { publicId } })).toBe(0);
  });

  it('keeps a deletion owed again during the owed pass pending, even when the claimed one is in use', async () => {
    const publicId = `${tag}_reowed_${counter}`;
    await raw.userUpload.create({
      data: {
        userId,
        publicId,
        resourceType: 'image',
        bytes: MB,
        pending: true,
        createdAt: new Date(Date.now() - 2 * 60 * 60_000),
      },
    });
    jest
      .spyOn(cloudinary.api, 'resources_by_tag')
      .mockResolvedValue({ resources: [] } as never);
    jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'error' });
    jest.spyOn(service, 'isInUse').mockImplementation(async (id) => {
      await service.deleteImage(id).catch(() => undefined);
      return true;
    });

    await new OrphanedUploadReconciler(prisma, service).reconcile(
      Date.now() - 1000,
    );

    const row = await raw.userUpload.findUniqueOrThrow({ where: { publicId } });
    expect(row.pending).toBe(true);
  });

  it.each([
    [
      'an avatar',
      (url: string) =>
        raw.avatar.create({ data: { name: `${tag}_av_${counter}`, url } }),
    ],
    [
      'a live voice',
      (url: string) =>
        raw.voice.create({
          data: { userId, name: 'Dad', type: 'uploaded', url },
        }),
    ],
    [
      'a story cover',
      (url: string) =>
        raw.story.create({
          data: {
            title: `${tag}_st_${counter}`,
            description: 'd',
            language: 'en',
            coverImageUrl: url,
            audioUrl: '',
            isInteractive: false,
            ageMin: 1,
            ageMax: 2,
          },
        }),
    ],
  ])(
    'counts an upload as in use by %s whose url is percent-encoded',
    async (_label, attach) => {
      const publicId = `storytime/avatars/${tag}_inuse_${counter}`;
      await attach(
        `https://res.cloudinary.com/demo/image/upload/v1/%73torytime/avatars/${tag}_inuse_${counter}.png`,
      );

      try {
        expect(await service.isInUse(publicId)).toBe(true);
      } finally {
        await raw.avatar.deleteMany({ where: { name: { startsWith: tag } } });
        await raw.story.deleteMany({ where: { title: { startsWith: tag } } });
      }
    },
  );

  it('finds an encoded reference on a later page after the last row of a page is deleted', async () => {
    const publicId = `storytime/avatars/${tag}_paged_${counter}`;
    await raw.avatar.createMany({
      data: Array.from({ length: 201 }, (_, i) => ({
        name: `${tag}_pg_${i}`,
        url: `https://res.cloudinary.com/demo/image/upload/v1/%6Fther_${tag}_${i}.png`,
      })),
    });
    const [last] = await raw.avatar.findMany({
      where: { name: { startsWith: `${tag}_pg_` } },
      orderBy: { id: 'desc' },
      take: 1,
    });
    await raw.avatar.update({
      where: { id: last.id },
      data: {
        url: `https://res.cloudinary.com/demo/image/upload/v1/%73torytime/avatars/${tag}_paged_${counter}.png`,
      },
    });
    const read = prisma.avatar.findMany.bind(prisma.avatar) as (
      args: unknown,
    ) => Promise<{ id: string }[]>;
    let pages = 0;
    jest.spyOn(prisma.avatar, 'findMany').mockImplementation(((args: unknown) =>
      read(args).then(async (rows) => {
        if (pages++ === 0 && rows.length > 0) {
          await raw.avatar.delete({ where: { id: rows[rows.length - 1].id } });
        }
        return rows;
      })) as never);

    try {
      expect(await service.isInUse(publicId)).toBe(true);
    } finally {
      await raw.avatar.deleteMany({ where: { name: { startsWith: tag } } });
    }
  });

  it('does not count a deleted voice whose url is percent-encoded as a use', async () => {
    const publicId = `storytime/avatars/${tag}_gone_${counter}`;
    await raw.voice.create({
      data: {
        userId,
        name: 'Dad',
        type: 'uploaded',
        url: `https://res.cloudinary.com/demo/video/upload/v1/%73torytime/avatars/${tag}_gone_${counter}.mp3`,
        isDeleted: true,
        deletedAt: new Date(),
      },
    });

    expect(await service.isInUse(publicId)).toBe(false);
  });

  it('keeps publicId unique and cascades on user delete', async () => {
    await raw.userUpload.create({
      data: { userId, publicId: `${tag}_dup`, bytes: 1 },
    });
    await expect(
      raw.userUpload.create({
        data: { userId, publicId: `${tag}_dup`, bytes: 1 },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await raw.user.delete({ where: { id: userId } });
    expect(await raw.userUpload.count({ where: { userId } })).toBe(0);
  });

  describe('when the reservation is cancelled while the file uploads', () => {
    let sessionId: string;

    beforeEach(async () => {
      sessionId = (
        await raw.session.create({
          data: {
            userId,
            token: `${tag}_session_${counter}`,
            expiresAt: new Date(Date.now() + 60_000),
          },
        })
      ).id;
      jest
        .spyOn(cloudinary.uploader, 'destroy')
        .mockResolvedValue({ result: 'ok' });
    });

    const uploadWhile = (cancel: () => Promise<unknown>) => {
      jest.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation(((
        _o: unknown,
        cb: (e: unknown, r?: unknown) => void,
      ) => {
        const stream = new PassThrough();
        stream.on('finish', () => {
          void cancel().then(() =>
            cb(undefined, {
              public_id: `${tag}_cancelled_${counter}`,
              resource_type: 'image',
              secure_url: 'u',
              bytes: MB,
            }),
          );
        });
        stream.resume();
        return stream;
      }) as never);
      return service.uploadImage(file(MB), 'avatars', { userId, sessionId });
    };

    it('answers session revoked when a takeover revoked the session', async () => {
      await expect(
        uploadWhile(async () => {
          await raw.session.deleteMany({ where: { userId } });
          await raw.userUpload.deleteMany({ where: { userId, pending: true } });
        }),
      ).rejects.toBeInstanceOf(SessionRevokedError);
      expect(cloudinary.uploader.destroy).toHaveBeenCalledWith(
        `${tag}_cancelled_${counter}`,
        { resource_type: 'image' },
      );
      expect(await raw.userUpload.count({ where: { userId } })).toBe(0);
    });

    it('keeps the original error when the session is still live', async () => {
      await expect(
        uploadWhile(() =>
          raw.userUpload.deleteMany({ where: { userId, pending: true } }),
        ),
      ).rejects.toMatchObject({ code: 'P2025' });
    });

    it('keeps the original error when the session lookup fails', async () => {
      jest
        .spyOn(prisma.session, 'count')
        .mockRejectedValue(new Error('database unavailable'));

      await expect(
        uploadWhile(async () => {
          await raw.session.deleteMany({ where: { userId } });
          await raw.userUpload.deleteMany({ where: { userId, pending: true } });
        }),
      ).rejects.toMatchObject({ code: 'P2025' });
    });

    it('answers session revoked when only this session was revoked', async () => {
      await raw.session.create({
        data: {
          userId,
          token: `${tag}_other_session_${counter}`,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      await expect(
        uploadWhile(async () => {
          await raw.session.delete({ where: { id: sessionId } });
          await raw.userUpload.deleteMany({ where: { userId, pending: true } });
        }),
      ).rejects.toBeInstanceOf(SessionRevokedError);
    });

    const failedUploadWhile = (cancel: () => Promise<unknown>) => {
      jest.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation(((
        _o: unknown,
        cb: (e: unknown, r?: unknown) => void,
      ) => {
        const stream = new PassThrough();
        stream.on('finish', () => {
          void cancel().then(() => cb(new Error('cdn down')));
        });
        stream.resume();
        return stream;
      }) as never);
      return service.uploadImage(file(MB), 'avatars', { userId, sessionId });
    };

    it('answers session revoked when the upload fails after a takeover revoked the session', async () => {
      await expect(
        failedUploadWhile(() => raw.session.deleteMany({ where: { userId } })),
      ).rejects.toBeInstanceOf(SessionRevokedError);
      expect(await raw.userUpload.count({ where: { userId } })).toBe(0);
    });

    it('keeps the upload error when the upload fails under a live session', async () => {
      await expect(failedUploadWhile(() => Promise.resolve())).rejects.toThrow(
        'Image upload failed: cdn down',
      );
    });

    const overQuota = () =>
      raw.userUpload.create({
        data: { userId, bytes: 150 * MB, pending: false },
      });

    it('answers session revoked when the session was revoked before the upload hit the quota', async () => {
      await overQuota();
      await raw.session.deleteMany({ where: { userId } });

      await expect(
        service.uploadImage(file(120 * MB), 'avatars', { userId, sessionId }),
      ).rejects.toBeInstanceOf(SessionRevokedError);
    });

    it('keeps the quota error under a live session', async () => {
      await overQuota();

      await expect(
        service.uploadImage(file(120 * MB), 'avatars', { userId, sessionId }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    it('keeps the quota error when the session lookup fails', async () => {
      await overQuota();
      await raw.session.deleteMany({ where: { userId } });
      jest
        .spyOn(prisma.session, 'count')
        .mockRejectedValue(new Error('database unavailable'));

      await expect(
        service.uploadImage(file(120 * MB), 'avatars', { userId, sessionId }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });
  });

  it('carries the session of the caller into the upload owner', () => {
    expect(
      uploadOwner({
        userId: 'u-1',
        userRole: 'user',
        email: 'a@b.c',
        expiry: 0,
        authSessionId: 's-1',
      }),
    ).toEqual({ userId: 'u-1', exempt: false, sessionId: 's-1' });
  });
});
