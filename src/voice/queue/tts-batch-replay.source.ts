import { Injectable, OnModuleInit } from '@nestjs/common';
import {
  JobEvent,
  JobEventsService,
  JobEventType,
  JobReplaySource,
} from '@/notification/services/job-events.service';
import { TtsBatchStatus } from './tts-batch-job.interface';
import { TtsBatchQueueService } from './tts-batch-queue.service';
import { batchProgress } from './tts-batch-progress';

export const MAX_PENDING_SNAPSHOTS = 50;

@Injectable()
export class TtsBatchReplaySource implements JobReplaySource, OnModuleInit {
  constructor(
    private readonly jobEvents: JobEventsService,
    private readonly queueService: TtsBatchQueueService,
  ) {}

  onModuleInit(): void {
    this.jobEvents.registerReplaySource(this);
  }

  private pendingSnapshots = 0;

  async snapshot(jobId: string, userId: string): Promise<JobEvent[] | null> {
    if (this.pendingSnapshots >= MAX_PENDING_SNAPSHOTS) return null;
    this.pendingSnapshots++;
    let snapshot: Awaited<ReturnType<TtsBatchQueueService['getBatchSnapshot']>>;
    try {
      snapshot = await this.queueService.getBatchSnapshot(jobId, userId);
    } finally {
      this.pendingSnapshots--;
    }
    if (!snapshot) return null;

    const { status, finalized, totalPositions } = snapshot;
    const completedCount = status.completedParagraphs.length;
    const failedCount = status.failedParagraphs.length;
    const processed = new Set([
      ...status.completedParagraphs.map(({ index }) => index),
      ...status.failedParagraphs,
    ]);
    const progress = batchProgress(processed.size, totalPositions);
    const timestamp = new Date();
    const base = { jobId, userId, jobType: 'voice' as const, timestamp };

    const events: JobEvent[] = status.completedParagraphs.map(
      ({ index, audioUrl }) => ({
        ...base,
        type: JobEventType.PROGRESS,
        progress,
        result: { paragraphIndex: index, audioUrl },
      }),
    );

    if (!finalized) return events;

    if (status.status === TtsBatchStatus.COMPLETED) {
      events.push({
        ...base,
        type: JobEventType.COMPLETED,
        progress: 100,
        result: {
          totalParagraphs: status.totalQueued,
          completedParagraphs: completedCount,
          failedParagraphs: failedCount,
        },
      });
    } else if (status.status === TtsBatchStatus.FAILED) {
      events.push({
        ...base,
        type: JobEventType.FAILED,
        error: status.error || 'Audio generation failed',
      });
    }
    return events;
  }
}
