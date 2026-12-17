import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '@/prisma/prisma.service';
import { UploadService, describeError } from '@/upload/upload.service';
import { ElevenLabsTTSProvider } from './providers/eleven-labs-tts.provider';

const BATCH_SIZE = 25;
const RETRY_AFTER_MS = 15 * 60 * 1000;

interface RetainedUpload {
  id: string;
  userId: string;
  elevenLabsVoiceId: string | null;
  publicId: string | null;
}

@Injectable()
export class RetainedUploadCleanup {
  private readonly logger = new Logger(RetainedUploadCleanup.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly elevenLabs: ElevenLabsTTSProvider,
    private readonly uploads: UploadService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR, { name: 'retainedVoiceUploadCleanup' })
  async runOnSchedule(): Promise<void> {
    try {
      await this.run();
    } catch (error) {
      this.logger.error(
        `Retained voice upload cleanup failed: ${describeError(error)}`,
      );
    }
  }

  async run(): Promise<void> {
    for (const row of await this.claim()) {
      const cloneGone = await this.attempt(
        row,
        'clone',
        row.elevenLabsVoiceId,
        (id) => this.elevenLabs.deleteVoice(id),
      );
      const fileGone = await this.attempt(row, 'file', row.publicId, (id) =>
        this.uploads.releaseRecorded(id, row.userId),
      );
      if (cloneGone && fileGone) {
        await this.prisma.voice.deleteMany({
          where: { id: row.id, isDeleted: true, url: null },
        });
      } else {
        await this.prisma.voice.updateMany({
          where: { id: row.id },
          data: {
            ...(cloneGone && { elevenLabsVoiceId: null }),
            ...(fileGone && { publicId: null }),
          },
        });
      }
    }
  }

  private claim(): Promise<RetainedUpload[]> {
    const cutoff = new Date(Date.now() - RETRY_AFTER_MS);
    return this.prisma.$queryRaw<RetainedUpload[]>`
      UPDATE voices SET "deletedAt" = now()
      WHERE id IN (
        SELECT id FROM voices
        WHERE "isDeleted" = true AND type = 'uploaded' AND url IS NULL
          AND "userId" IS NOT NULL AND "deletedAt" < ${cutoff}
          AND ("elevenLabsVoiceId" IS NOT NULL OR "publicId" IS NOT NULL)
        ORDER BY "deletedAt"
        LIMIT ${BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, "userId", "elevenLabsVoiceId", "publicId"`;
  }

  private async attempt(
    row: RetainedUpload,
    what: string,
    id: string | null,
    release: (id: string) => Promise<unknown>,
  ): Promise<boolean> {
    if (!id) return true;
    try {
      await release(id);
      return true;
    } catch (error) {
      this.logger.error(
        `Could not release the ${what} "${id}" of voice ${row.id}: ${describeError(error)}`,
      );
      return false;
    }
  }
}
