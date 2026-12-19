import { PayloadTooLargeException } from '@nestjs/common';
import { SessionRevokedError } from '@/prisma/live-session';
import { PassThrough } from 'stream';
import { v2 as cloudinary } from 'cloudinary';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UploadService, uploadOwner } from './upload.service';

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

    const uploadAfterCancelling = (
      cancel: () => Promise<unknown>,
      respond: (cb: (e: unknown, r?: unknown) => void) => void,
    ) => {
      let failFixture!: (error: Error) => void;
      const fixtureFailed = new Promise<never>((_, reject) => {
        failFixture = reject;
      });
      jest.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation(((
        _o: unknown,
        cb: (e: unknown, r?: unknown) => void,
      ) => {
        const stream = new PassThrough();
        stream.on('finish', () => {
          cancel().then(
            () => respond(cb),
            (error: unknown) =>
              failFixture(
                new Error('the test could not cancel the reservation', {
                  cause: error,
                }),
              ),
          );
        });
        stream.resume();
        return stream;
      }) as never);
      return Promise.race([
        service.uploadImage(file(MB), 'avatars', { userId, sessionId }),
        fixtureFailed,
      ]);
    };

    const uploadWhile = (cancel: () => Promise<unknown>) =>
      uploadAfterCancelling(cancel, (cb) =>
        cb(undefined, {
          public_id: `${tag}_cancelled_${counter}`,
          resource_type: 'image',
          secure_url: 'u',
          bytes: MB,
        }),
      );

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

    const failedUploadWhile = (cancel: () => Promise<unknown>) =>
      uploadAfterCancelling(cancel, (cb) => cb(new Error('cdn down')));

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
