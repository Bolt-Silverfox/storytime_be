import { Logger } from '@nestjs/common';
import { DailyChallengeService } from './daily-challenge.service';
import { StoryService } from './story.service';

const CRON_METADATA = 'SCHEDULE_CRON_OPTIONS';

const cronHandlers = (cls: { prototype: object }) =>
  Object.getOwnPropertyNames(cls.prototype).filter((name) => {
    const member = (cls.prototype as Record<string, unknown>)[name];
    return (
      typeof member === 'function' &&
      Reflect.getMetadata(CRON_METADATA, member) !== undefined
    );
  });

describe('daily challenge job', () => {
  const inDailyChallengeDay = jest.fn();
  const findKidById = jest.fn().mockResolvedValue({ id: 'k1' });
  const findTodaysDailyChallengeAssignment = jest
    .fn()
    .mockResolvedValue({ id: 'a1' });
  const service = new DailyChallengeService({
    inDailyChallengeDay,
    findKidById,
    findTodaysDailyChallengeAssignment,
  } as never);
  const logged = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  beforeEach(() => {
    inDailyChallengeDay.mockReset();
    for (const level of ['log', 'warn', 'error'] as const) {
      logged[level].mockReset();
      jest.spyOn(Logger.prototype, level).mockImplementation(logged[level]);
    }
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('is scheduled by exactly one cron handler, at midnight UTC', () => {
    expect(cronHandlers(StoryService)).toEqual([]);
    expect(cronHandlers(DailyChallengeService)).toEqual([
      'handleDailyChallengeAssignment',
    ]);
    expect(
      Reflect.getMetadata(
        CRON_METADATA,
        DailyChallengeService.prototype.handleDailyChallengeAssignment,
      ),
    ).toMatchObject({ cronTime: '0 0 * * *', timeZone: 'UTC' });
  });

  it('runs once when every kid was assigned', async () => {
    inDailyChallengeDay.mockResolvedValue({ assigned: 2, failed: 0 });

    await service.handleDailyChallengeAssignment();

    expect(inDailyChallengeDay).toHaveBeenCalledTimes(1);
    expect(logged.error).not.toHaveBeenCalled();
  });

  it('runs again when the first run reports failed kids', async () => {
    inDailyChallengeDay
      .mockResolvedValueOnce({ assigned: 1, failed: 1 })
      .mockResolvedValueOnce({ assigned: 1, failed: 0 });

    await service.handleDailyChallengeAssignment();

    expect(inDailyChallengeDay).toHaveBeenCalledTimes(2);
    expect(logged.error).not.toHaveBeenCalled();
  });

  it('runs again when the first run throws', async () => {
    inDailyChallengeDay
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ assigned: 2, failed: 0 });

    await service.handleDailyChallengeAssignment();

    expect(inDailyChallengeDay).toHaveBeenCalledTimes(2);
  });

  it('stops after the second run and logs the kids left without a challenge as an error', async () => {
    inDailyChallengeDay.mockResolvedValue({ assigned: 0, failed: 3 });

    await service.handleDailyChallengeAssignment();

    expect(inDailyChallengeDay).toHaveBeenCalledTimes(2);
    expect(logged.error).toHaveBeenCalledWith(
      expect.stringContaining('3 kids have no daily challenge'),
    );
  });

  it("looks up today's assignment between UTC midnights", async () => {
    jest.useFakeTimers({ now: new Date('2026-12-24T23:30:00.000Z') });

    await service.getTodaysDailyChallengeAssignment('k1');

    expect(findTodaysDailyChallengeAssignment).toHaveBeenCalledWith(
      'k1',
      new Date('2026-12-24T00:00:00.000Z'),
      new Date('2026-12-25T00:00:00.000Z'),
    );
  });
});
