import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { JwtPayload } from '@/shared/guards/auth.guard';
import { PrismaService } from '@/prisma/prisma.service';
import { isSessionLive, SessionRevokedError } from '@/prisma/live-session';
import { MAX_USER_UPLOAD_BYTES } from '@/shared/constants/upload.constants';
import {
  v2 as cloudinary,
  UploadApiResponse,
  UploadApiErrorResponse,
} from 'cloudinary';
import toStream from 'buffer-to-stream';
import { publicIdsInUrl } from './asset-url';

const ENCODED_REFERENCE_PAGE = 200;

type EncodedPage = (
  after: { id?: { gt: string } },
  page: { take: number; orderBy: { id: 'asc' } },
) => Promise<{ id: string; url: string | null }[]>;

export const STALE_RESERVATION_MS = 15 * 60_000;
export const PENDING_UPLOAD_TAG = 'st-upload-pending';
export const USER_CONTEXT_KEY = 'st_user';
export const RESERVATION_CONTEXT_KEY = 'st_reservation';
export const UPLOAD_QUOTA_EXCEEDED = 'UPLOAD_QUOTA_EXCEEDED';

export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface UploadOwner {
  userId: string;
  exempt?: boolean;
  sessionId?: string;
}

interface PendingMark {
  tags: string[];
  context: Record<string, string>;
}

export const uploadOwner = (auth: JwtPayload): UploadOwner => ({
  userId: auth.userId,
  exempt: auth.userRole === 'admin',
  sessionId: auth.authSessionId,
});

@Injectable()
export class UploadService {
  private readonly logger = new Logger(UploadService.name);

  constructor(private readonly prisma: PrismaService) {}

  async uploadFile(
    file: Express.Multer.File,
    owner?: UploadOwner,
  ): Promise<UploadApiResponse> {
    return this.countedUpload(owner, file.size, (mark) =>
      this.putFile(file, mark),
    );
  }

  async uploadImage(
    file: Express.Multer.File,
    folder: string,
    owner?: UploadOwner,
  ): Promise<UploadApiResponse> {
    return this.countedUpload(owner, file.size, (mark) =>
      this.putImage(file, folder, mark),
    );
  }

  private async countedUpload(
    owner: UploadOwner | undefined,
    incomingBytes: number,
    upload: (mark?: PendingMark) => Promise<UploadApiResponse>,
  ): Promise<UploadApiResponse> {
    if (!owner) return upload();
    let reservationId: string;
    try {
      reservationId = await this.reserve(
        owner.userId,
        incomingBytes,
        !!owner.exempt,
      );
    } catch (error) {
      if (await this.sessionRevoked(owner)) {
        throw new SessionRevokedError();
      }
      throw error;
    }
    let result: UploadApiResponse;
    try {
      result = await upload({
        tags: [PENDING_UPLOAD_TAG],
        context: {
          [USER_CONTEXT_KEY]: owner.userId,
          [RESERVATION_CONTEXT_KEY]: reservationId,
        },
      });
    } catch (error) {
      await this.releaseReservation(reservationId);
      if (await this.sessionRevoked(owner)) {
        throw new SessionRevokedError();
      }
      throw error;
    }
    try {
      await this.prisma.$transaction([
        this.prisma.userUpload.deleteMany({
          where: { publicId: result.public_id, NOT: { id: reservationId } },
        }),
        this.prisma.userUpload.update({
          where: { id: reservationId },
          data: {
            publicId: result.public_id,
            resourceType: result.resource_type,
            bytes: result.bytes,
            pending: false,
          },
        }),
      ]);
    } catch (error) {
      if (await this.destroyAfterFailedRecord(result)) {
        await this.releaseReservation(reservationId);
      } else {
        await this.keepAsRecorded(reservationId, result);
      }
      if (await this.sessionRevoked(owner)) {
        throw new SessionRevokedError();
      }
      throw error;
    }
    void this.clearPendingTag(result.public_id, result.resource_type);
    return result;
  }

  private async sessionRevoked({
    userId,
    sessionId,
  }: UploadOwner): Promise<boolean> {
    if (!sessionId) return false;
    return !(await isSessionLive(this.prisma, userId, sessionId).catch(
      () => true,
    ));
  }

  private async clearPendingTag(
    publicId: string,
    resourceType: string,
  ): Promise<void> {
    try {
      await cloudinary.uploader.remove_tag(PENDING_UPLOAD_TAG, [publicId], {
        resource_type: resourceType,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to clear the pending tag on asset "${publicId}": ${describeError(error)}`,
      );
    }
  }

  private async keepAsRecorded(
    reservationId: string,
    result: UploadApiResponse,
  ): Promise<void> {
    await this.prisma.userUpload
      .update({
        where: { id: reservationId },
        data: {
          publicId: result.public_id,
          resourceType: result.resource_type,
          bytes: result.bytes,
          pending: false,
        },
      })
      .catch((error: unknown) =>
        this.logger.warn(
          `Failed to record undeleted asset "${result.public_id}": ${String(error)}`,
        ),
      );
  }

  private async destroyAfterFailedRecord(
    result: UploadApiResponse,
  ): Promise<boolean> {
    const reason = await cloudinary.uploader
      .destroy(result.public_id, { resource_type: result.resource_type })
      .then((r: { result?: string }) =>
        r.result === 'ok' ? null : `Cloudinary answered "${r.result}"`,
      )
      .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    if (reason) {
      this.logger.warn(
        `Failed to destroy asset "${result.public_id}" after a failed upload record: ${reason}`,
      );
    }
    return !reason;
  }

  private async reserve(
    userId: string,
    incomingBytes: number,
    exempt: boolean,
  ): Promise<string> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user_upload:${userId}`}))`;
      await tx.userUpload.deleteMany({
        where: {
          userId,
          publicId: null,
          pending: true,
          createdAt: { lt: new Date(Date.now() - STALE_RESERVATION_MS) },
        },
      });
      const { _sum } = await tx.userUpload.aggregate({
        where: { userId },
        _sum: { bytes: true },
      });
      if (
        !exempt &&
        (_sum.bytes ?? 0) + incomingBytes > MAX_USER_UPLOAD_BYTES
      ) {
        throw new PayloadTooLargeException({
          statusCode: 413,
          error: UPLOAD_QUOTA_EXCEEDED,
          code: UPLOAD_QUOTA_EXCEEDED,
          message:
            'Upload storage limit reached. Delete some uploads and try again.',
        });
      }
      const row = await tx.userUpload.create({
        data: { userId, bytes: incomingBytes, pending: true },
        select: { id: true },
      });
      return row.id;
    });
  }

  private async releaseReservation(id: string): Promise<void> {
    await this.prisma.userUpload
      .deleteMany({ where: { id } })
      .catch((error: unknown) =>
        this.logger.warn(
          `Failed to release upload reservation: ${String(error)}`,
        ),
      );
  }

  private putFile(
    file: Express.Multer.File,
    mark?: PendingMark,
  ): Promise<UploadApiResponse> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: 'storytime',
          resource_type: 'auto',
          ...mark,
        },
        (error: UploadApiErrorResponse, result?: UploadApiResponse) => {
          if (error) {
            this.logger.error('Cloudinary upload error:', error);
            return reject(
              new InternalServerErrorException(
                `Upload failed: ${error.message}`,
              ),
            );
          }
          if (!result) {
            return reject(
              new InternalServerErrorException(
                'Cloudinary upload returned no result',
              ),
            );
          }
          resolve(result);
        },
      );
      toStream(file.buffer).pipe(uploadStream);
    });
  }

  private putImage(
    file: Express.Multer.File,
    folder: string,
    mark?: PendingMark,
  ): Promise<UploadApiResponse> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: `storytime/${folder}`,
          resource_type: 'image',
          transformation: [
            { width: 500, height: 500, crop: 'limit' },
            { quality: 'auto' },
            { format: 'webp' },
          ],
          ...mark,
        },
        (error: UploadApiErrorResponse, result?: UploadApiResponse) => {
          if (error) {
            this.logger.error('Cloudinary image upload error:', error);
            return reject(
              new InternalServerErrorException(
                `Image upload failed: ${error.message}`,
              ),
            );
          }
          if (!result) {
            return reject(
              new InternalServerErrorException(
                'Cloudinary image upload returned no result',
              ),
            );
          }
          resolve(result);
        },
      );
      toStream(file.buffer).pipe(uploadStream);
    });
  }

  async uploadImageFromBuffer(
    buffer: Buffer,
    folder: string,
  ): Promise<UploadApiResponse> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: `storytime/${folder}`,
          resource_type: 'image',
          transformation: [
            { width: 1024, height: 1024, crop: 'limit' },
            { quality: 'auto' },
            { format: 'webp' },
          ],
        },
        (error: UploadApiErrorResponse, result?: UploadApiResponse) => {
          if (error) {
            this.logger.error('Cloudinary buffer upload error:', error);
            return reject(
              new InternalServerErrorException(
                `Image buffer upload failed: ${error.message}`,
              ),
            );
          }
          if (!result) {
            return reject(
              new InternalServerErrorException(
                'Cloudinary buffer upload returned no result',
              ),
            );
          }
          resolve(result);
        },
      );
      uploadStream.end(buffer);
    });
  }

  async uploadImageFromUrl(
    imageUrl: string,
    folder: string,
  ): Promise<UploadApiResponse> {
    try {
      const result = await cloudinary.uploader.upload(imageUrl, {
        folder: `storytime/${folder}`,
        resource_type: 'image',
        transformation: [
          { width: 1024, height: 1024, crop: 'limit' },
          { quality: 'auto' },
          { format: 'webp' },
        ],
      });
      return result;
    } catch (error) {
      this.logger.error('Cloudinary URL upload error:', error);
      throw new InternalServerErrorException(
        `Image URL upload failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  async deleteOwned(publicId: string, auth: JwtPayload): Promise<void> {
    const row = await this.prisma.userUpload.findFirst({
      where: { publicId },
      select: { userId: true },
    });
    if (!row || (row.userId !== auth.userId && auth.userRole !== 'admin')) {
      throw new NotFoundException('Upload not found');
    }
    if (await this.isInUse(publicId)) {
      throw new ConflictException('This upload is still in use');
    }
    await this.deleteImage(publicId);
  }

  async isInUse(publicId: string): Promise<boolean> {
    const [avatars, voices, stories] = await Promise.all([
      this.prisma.avatar.count({
        where: {
          OR: [{ publicId }, { url: { contains: publicId } }],
        },
      }),
      this.prisma.voice.count({
        where: { url: { contains: publicId }, isDeleted: false },
      }),
      this.prisma.story.count({
        where: { coverImageUrl: { contains: publicId } },
      }),
    ]);
    if (avatars + voices + stories > 0) return true;
    return this.isInEncodedUse(publicId);
  }

  private async isInEncodedUse(publicId: string): Promise<boolean> {
    const encoded = { contains: '%' };
    const select = { id: true, url: true };
    const sources: EncodedPage[] = [
      (after, page) =>
        this.prisma.avatar.findMany({
          where: { url: encoded, ...after },
          select,
          ...page,
        }),
      (after, page) =>
        this.prisma.voice.findMany({
          where: { url: encoded, isDeleted: false, ...after },
          select,
          ...page,
        }),
      (after, page) =>
        this.prisma.story
          .findMany({
            where: { coverImageUrl: encoded, ...after },
            select: { id: true, coverImageUrl: true },
            ...page,
          })
          .then((rows) =>
            rows.map((r) => ({ id: r.id, url: r.coverImageUrl })),
          ),
    ];
    for (const source of sources) {
      if (await this.someEncodedRowNames(source, publicId)) return true;
    }
    return false;
  }

  private async someEncodedRowNames(
    source: EncodedPage,
    publicId: string,
  ): Promise<boolean> {
    let last: string | undefined;
    for (;;) {
      const rows = await source(last ? { id: { gt: last } } : {}, {
        take: ENCODED_REFERENCE_PAGE,
        orderBy: { id: 'asc' },
      });
      if (
        rows.some(
          (row) =>
            row.url !== null && publicIdsInUrl(row.url).includes(publicId),
        )
      ) {
        return true;
      }
      if (rows.length < ENCODED_REFERENCE_PAGE) return false;
      last = rows[rows.length - 1].id;
    }
  }

  async assertNotOwedDeletion(url: string): Promise<void> {
    const owed = await this.prisma.userUpload.findFirst({
      where: { pending: true, publicId: { in: publicIdsInUrl(url) } },
      select: { id: true },
    });
    if (owed) {
      throw new ConflictException('This image is being deleted');
    }
  }

  async releaseRecorded(publicId: string, userId: string): Promise<boolean> {
    const recorded = await this.prisma.userUpload.findFirst({
      where: { publicId, userId },
      select: { resourceType: true },
    });
    if (!recorded) return false;
    await this.deleteImage(publicId, recorded.resourceType ?? undefined);
    return true;
  }

  async deleteImage(publicId: string, resourceType?: string): Promise<void> {
    try {
      const recorded = await this.prisma.userUpload.findFirst({
        where: { publicId },
        select: { resourceType: true },
      });
      const type = resourceType ?? recorded?.resourceType ?? undefined;
      const result = type
        ? await cloudinary.uploader.destroy(publicId, { resource_type: type })
        : await cloudinary.uploader.destroy(publicId);
      const goneAlready =
        result.result === 'not found' &&
        !!recorded?.resourceType &&
        recorded.resourceType === type;
      if (result.result !== 'ok' && !goneAlready) {
        this.logger.error('Cloudinary delete failed:', result);
        throw new InternalServerErrorException(
          `Delete failed: ${result.result}`,
        );
      }
      await this.prisma.userUpload.deleteMany({ where: { publicId } });
    } catch (error) {
      this.logger.error('Cloudinary delete error:', error);
      await this.oweDeletion(publicId);
      if (error instanceof InternalServerErrorException) {
        throw error;
      }
      throw new InternalServerErrorException(
        `Delete failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  private async oweDeletion(publicId: string): Promise<void> {
    await this.prisma.userUpload
      .updateMany({
        where: { publicId },
        data: { pending: true, createdAt: new Date() },
      })
      .catch((error: unknown) =>
        this.logger.error(
          `Failed to keep asset "${publicId}" owed for deletion: ${describeError(error)}`,
        ),
      );
  }

  async uploadAudioBuffer(buffer: Buffer, filename: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: 'storytime/audio',
          resource_type: 'video',
          public_id: filename,
        },
        (error: UploadApiErrorResponse, result?: UploadApiResponse) => {
          if (error) {
            this.logger.error('Cloudinary audio upload error:', error);
            return reject(
              new InternalServerErrorException(
                `Audio upload failed: ${error.message}`,
              ),
            );
          }
          if (!result) {
            return reject(
              new InternalServerErrorException(
                'Cloudinary audio upload returned no result',
              ),
            );
          }
          resolve(result.secure_url);
        },
      );
      toStream(buffer).pipe(uploadStream);
    });
  }
}
