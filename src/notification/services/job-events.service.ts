import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { JOB_EVENTS_BUS, JobEventsBus } from '../job-events-redis.provider';
import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import { Subject, Observable, filter, map } from 'rxjs';

/**
 * Job Event Types
 */
export enum JobEventType {
  PROGRESS = 'progress',
  COMPLETED = 'completed',
  FAILED = 'failed',
}

/**
 * Job Event Payload
 */
export interface JobEvent {
  type: JobEventType;
  jobId: string;
  userId: string;
  jobType: 'story' | 'voice';
  progress?: number;
  progressMessage?: string;
  result?: {
    storyId?: string;
    title?: string;
    audioUrl?: string;
    // Voice batch fields: which paragraph became ready, and (on completion) the
    // batch tally so a reader knows whether every position was narrated.
    paragraphIndex?: number;
    totalParagraphs?: number;
    completedParagraphs?: number;
    failedParagraphs?: number;
  };
  error?: string;
  timestamp: Date;
}

/**
 * SSE Message Event format for NestJS
 */
export interface SseMessageEvent {
  data: string;
  id?: string;
  type?: string;
  retry?: number;
}

export const REPLAY_SNAPSHOT_TIMEOUT_MS = 5_000;

const JOB_EVENT_TYPES = new Set<JobEventType>(Object.values(JobEventType));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const closeConnection = async (client: Redis): Promise<void> => {
  if (client.status === 'ready') {
    await client.quit().catch(() => client.disconnect());
  } else {
    client.disconnect();
  }
};

const isTerminal = (event: JobEvent): boolean =>
  event.type === JobEventType.COMPLETED || event.type === JobEventType.FAILED;

export interface JobReplaySource {
  snapshot(jobId: string, userId: string): Promise<JobEvent[] | null>;
}

/**
 * Job Events Service
 * Manages SSE connections and broadcasts job events to connected clients
 */
@Injectable()
export class JobEventsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobEventsService.name);
  private readonly eventSubject = new Subject<JobEvent>();

  constructor(
    @Optional() @Inject(JOB_EVENTS_BUS) private readonly bus?: JobEventsBus,
  ) {}

  private readonly instanceId = randomUUID();
  private relayWarned = false;
  private replaySource?: JobReplaySource;

  private readonly warnRelayDown = (error: unknown): void => {
    if (this.relayWarned) return;
    this.relayWarned = true;
    this.logger.warn(
      `Job event relay unavailable, events stay on this instance: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  };

  private readonly onRelayMessage = (channel: string, message: string) => {
    if (channel !== this.bus?.channel) return;
    const event = this.parseRelayed(message);
    if (event) this.eventSubject.next(event);
  };

  onModuleInit(): void {
    if (!this.bus) return;
    const { publisher, subscriber, channel } = this.bus;
    publisher.on('error', this.warnRelayDown);
    subscriber.on('error', this.warnRelayDown);
    subscriber.on('message', this.onRelayMessage);
    publisher.connect().catch(this.warnRelayDown);
    subscriber.subscribe(channel).catch(this.warnRelayDown);
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.bus) return;
    const { publisher, subscriber } = this.bus;
    await Promise.all([subscriber, publisher].map(closeConnection));
  }

  registerReplaySource(source: JobReplaySource): void {
    this.replaySource = source;
  }

  /**
   * Emit a job event to all subscribers
   */
  emit(event: JobEvent): void {
    this.logger.debug(
      `Emitting job event: ${event.type} for job ${event.jobId}`,
    );
    this.eventSubject.next(event);
    this.relay(event);
  }

  private relay(event: JobEvent): void {
    if (!this.bus) return;
    this.bus.publisher
      .publish(
        this.bus.channel,
        JSON.stringify({ origin: this.instanceId, event }),
      )
      .then(() => {
        this.relayWarned = false;
      }, this.warnRelayDown);
  }

  private parseRelayed(message: string): JobEvent | null {
    let envelope: unknown;
    try {
      envelope = JSON.parse(message);
    } catch {
      return null;
    }
    if (!isRecord(envelope) || envelope.origin === this.instanceId) {
      return null;
    }
    const event = envelope.event;
    if (
      !isRecord(event) ||
      typeof event.jobId !== 'string' ||
      typeof event.userId !== 'string' ||
      !JOB_EVENT_TYPES.has(event.type as JobEventType) ||
      (event.jobType !== 'story' && event.jobType !== 'voice')
    ) {
      return null;
    }
    const timestamp = new Date(
      typeof event.timestamp === 'string' ? event.timestamp : NaN,
    );
    return {
      type: event.type as JobEventType,
      jobId: event.jobId,
      userId: event.userId,
      jobType: event.jobType,
      ...(typeof event.progress === 'number'
        ? { progress: event.progress }
        : {}),
      ...(typeof event.progressMessage === 'string'
        ? { progressMessage: event.progressMessage }
        : {}),
      ...(isRecord(event.result) ? { result: event.result } : {}),
      ...(typeof event.error === 'string' ? { error: event.error } : {}),
      timestamp: Number.isNaN(timestamp.getTime()) ? new Date() : timestamp,
    };
  }

  /**
   * Emit a progress event
   */
  emitProgress(
    jobId: string,
    userId: string,
    jobType: 'story' | 'voice',
    progress: number,
    progressMessage?: string,
  ): void {
    this.emit({
      type: JobEventType.PROGRESS,
      jobId,
      userId,
      jobType,
      progress,
      progressMessage,
      timestamp: new Date(),
    });
  }

  /**
   * Emit a completion event for story jobs
   */
  emitStoryCompleted(
    jobId: string,
    userId: string,
    storyId: string,
    title: string,
  ): void {
    this.emit({
      type: JobEventType.COMPLETED,
      jobId,
      userId,
      jobType: 'story',
      progress: 100,
      result: { storyId, title },
      timestamp: new Date(),
    });
  }

  /**
   * Emit a completion event for voice jobs
   */
  emitVoiceCompleted(jobId: string, userId: string, audioUrl: string): void {
    this.emit({
      type: JobEventType.COMPLETED,
      jobId,
      userId,
      jobType: 'voice',
      progress: 100,
      result: { audioUrl },
      timestamp: new Date(),
    });
  }

  /**
   * Emit a per-paragraph readiness event for a voice batch.
   *
   * The reader consumes these to append playable audio to its playlist as each
   * paragraph finishes, rather than waiting for the whole batch. `progress` is
   * the batch-level percentage so a progress bar can advance alongside.
   */
  emitVoiceParagraphReady(
    jobId: string,
    userId: string,
    paragraphIndex: number,
    audioUrl: string,
    progress: number,
  ): void {
    this.emit({
      type: JobEventType.PROGRESS,
      jobId,
      userId,
      jobType: 'voice',
      progress,
      result: { paragraphIndex, audioUrl },
      timestamp: new Date(),
    });
  }

  /**
   * Emit the terminal completion event for a voice batch. Carries the tally so
   * the reader can tell full narration from a partial one (some paragraphs may
   * have exhausted every provider). Emit ONLY when no self-heal retry remains,
   * otherwise the reader would stop listening before healed paragraphs arrive.
   */
  emitVoiceBatchCompleted(
    jobId: string,
    userId: string,
    summary: {
      totalParagraphs: number;
      completedParagraphs: number;
      failedParagraphs: number;
    },
  ): void {
    this.emit({
      type: JobEventType.COMPLETED,
      jobId,
      userId,
      jobType: 'voice',
      progress: 100,
      result: {
        totalParagraphs: summary.totalParagraphs,
        completedParagraphs: summary.completedParagraphs,
        failedParagraphs: summary.failedParagraphs,
      },
      timestamp: new Date(),
    });
  }

  /**
   * Emit a failure event
   */
  emitFailed(
    jobId: string,
    userId: string,
    jobType: 'story' | 'voice',
    error: string,
  ): void {
    this.emit({
      type: JobEventType.FAILED,
      jobId,
      userId,
      jobType,
      error,
      timestamp: new Date(),
    });
  }

  /**
   * Subscribe to events for a specific user
   * Returns an Observable that can be used with @Sse() decorator
   */
  subscribeToUserEvents(userId: string): Observable<SseMessageEvent> {
    this.logger.log(`User ${userId} subscribed to job events via SSE`);

    return this.eventSubject.asObservable().pipe(
      filter((event) => event.userId === userId),
      map((event) => this.formatSseMessage(event)),
    );
  }

  /**
   * Subscribe to events for a specific job
   * Returns an Observable that can be used with @Sse() decorator
   */
  subscribeToJobEvents(
    jobId: string,
    userId: string,
  ): Observable<SseMessageEvent> {
    this.logger.log(`User ${userId} subscribed to job ${jobId} events via SSE`);

    const live$ = this.eventSubject
      .asObservable()
      .pipe(
        filter((event) => event.jobId === jobId && event.userId === userId),
      );

    return new Observable<JobEvent>((subscriber) => {
      const deliveredParagraphs = new Set<number>();
      let terminalDelivered = false;
      let highestProgress = 0;
      const deliver = (event: JobEvent): void => {
        if (isTerminal(event)) {
          if (terminalDelivered) return;
          terminalDelivered = true;
        } else {
          const index = event.result?.paragraphIndex;
          if (typeof index === 'number') {
            if (deliveredParagraphs.has(index)) return;
            deliveredParagraphs.add(index);
          }
          const { progress } = event;
          if (typeof progress === 'number') {
            if (progress < highestProgress) {
              event = { ...event, progress: highestProgress };
            } else {
              highestProgress = progress;
            }
          }
        }
        subscriber.next(event);
      };

      let buffered: JobEvent[] | null = [];
      const liveSubscription = live$.subscribe((event) => {
        if (buffered) buffered.push(event);
        else deliver(event);
      });

      void this.loadSnapshot(jobId, userId).then((snapshot) => {
        if (subscriber.closed || !buffered) return;
        const pending = buffered;
        buffered = null;
        const replayedTerminal = snapshot.find(isTerminal);
        snapshot.filter((event) => !isTerminal(event)).forEach(deliver);
        if (replayedTerminal) {
          pending.filter((event) => !isTerminal(event)).forEach(deliver);
          deliver(replayedTerminal);
        } else {
          pending.forEach(deliver);
        }
      });

      return () => liveSubscription.unsubscribe();
    }).pipe(map((event) => this.formatSseMessage(event)));
  }

  private async loadSnapshot(
    jobId: string,
    userId: string,
  ): Promise<JobEvent[]> {
    if (!this.replaySource) return [];
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('snapshot timed out')),
        REPLAY_SNAPSHOT_TIMEOUT_MS,
      );
    });
    try {
      return (
        (await Promise.race([
          this.replaySource.snapshot(jobId, userId),
          timedOut,
        ])) ?? []
      );
    } catch (error) {
      this.logger.warn(
        `Could not replay state for job ${jobId}: ${(error as Error).message}`,
      );
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Format event for SSE transmission
   */
  private formatSseMessage(event: JobEvent): SseMessageEvent {
    return {
      data: JSON.stringify({
        type: event.type,
        jobId: event.jobId,
        jobType: event.jobType,
        progress: event.progress,
        progressMessage: event.progressMessage,
        result: event.result,
        error: event.error,
        timestamp: event.timestamp.toISOString(),
      }),
      id: `${event.jobId}-${Date.now()}`,
      type: event.type,
    };
  }
}
