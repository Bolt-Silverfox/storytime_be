import { Injectable, OnModuleInit } from '@nestjs/common';
import {
  JobEvent,
  JobEventsService,
  JobEventType,
  JobReplaySource,
} from '@/notification/services/job-events.service';
import { TtsBatchStatus } from './tts-batch-job.interface';
import { batchProgress } from './tts-batch-progress';
import { TtsBatchQueueService } from './tts-batch-queue.service';

@Injectable()
export class TtsBatchReplaySource implements JobReplaySource, OnModuleInit {
  constructor(
    private readonly jobEvents: JobEventsService,
    private readonly queueService: TtsBatchQueueService,
  ) {}

  onModuleInit(): void {
    this.jobEvents.registerReplaySource(this);
  }

  async snapshot(jobId: string, userId: string): Promise<JobEvent[]> {
    const snapshot = await this.queueService.getBatchSnapshot(jobId, userId);
    if (!snapshot) return [];

    const { finalized, batch, totalPositions } = snapshot;
    const progress = batchProgress(
      batch.completedParagraphs.length + batch.failedParagraphs.length,
      totalPositions,
    );
    const base = {
      jobId,
      userId,
      jobType: 'voice' as const,
      timestamp: new Date(),
    };
    const events: JobEvent[] = batch.completedParagraphs.map(
      ({ index, audioUrl }) => ({
        ...base,
        type: JobEventType.PROGRESS,
        progress,
        result: { paragraphIndex: index, audioUrl },
      }),
    );
    if (!finalized) return events;

    if (batch.status === TtsBatchStatus.FAILED) {
      events.push({
        ...base,
        type: JobEventType.FAILED,
        error: batch.error ?? 'Audio generation failed',
      });
    } else if (
      batch.status === TtsBatchStatus.COMPLETED &&
      batch.completedParagraphs.length > 0
    ) {
      events.push({
        ...base,
        type: JobEventType.COMPLETED,
        progress: 100,
        result: {
          totalParagraphs: batch.totalQueued,
          completedParagraphs: batch.completedParagraphs.length,
          failedParagraphs: batch.failedParagraphs.length,
        },
      });
    }
    return events;
  }
}
