import { Logger } from '@nestjs/common';
import { OrphanedCloneReconciler } from './orphaned-clone-reconciler.service';
import { VoiceResponseMapper } from './voice-response.mapper';
import { ELEVEN_LABS_TO_VOICE_TYPE } from '../voice.constants';

const HOUR = 60 * 60_000;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const SYSTEM_CLONE = [...ELEVEN_LABS_TO_VOICE_TYPE.keys()][0];

const row = (id: string, clone = `clone-${id}`) => ({
  id,
  elevenLabsVoiceId: clone,
  deletedAt: new Date(NOW - 2 * HOUR),
});

describe('OrphanedCloneReconciler', () => {
  let repo: {
    findRetiredClones: jest.Mock;
    claimRetiredClone: jest.Mock;
    isElevenLabsIdUsedByAnotherVoice: jest.Mock;
    isVoiceSelected: jest.Mock;
    forgetRetiredClone: jest.Mock;
  };
  let provider: { deleteVoice: jest.Mock };
  let reconciler: OrphanedCloneReconciler;
  let error: jest.SpyInstance;

  beforeEach(() => {
    repo = {
      findRetiredClones: jest.fn().mockResolvedValue([]),
      claimRetiredClone: jest.fn().mockResolvedValue(true),
      isElevenLabsIdUsedByAnotherVoice: jest.fn().mockResolvedValue(false),
      isVoiceSelected: jest.fn().mockResolvedValue(false),
      forgetRetiredClone: jest.fn().mockResolvedValue(undefined),
    };
    provider = { deleteVoice: jest.fn().mockResolvedValue(undefined) };
    reconciler = new OrphanedCloneReconciler(
      repo as never,
      provider as never,
      new VoiceResponseMapper(),
    );
    error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('deletes a retired clone nothing uses and forgets it', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1')]);

    const summary = await reconciler.reconcile(NOW);

    expect(provider.deleteVoice).toHaveBeenCalledWith('clone-v1');
    expect(repo.forgetRetiredClone).toHaveBeenCalledWith('v1', 'clone-v1');
    expect(summary).toEqual({ deleted: 1, kept: 0, failed: 0 });
  });

  it('asks only for clones retired over an hour ago, at most 50 at a time', async () => {
    await reconciler.reconcile(NOW);

    expect(repo.findRetiredClones).toHaveBeenCalledWith(
      new Date(NOW - HOUR),
      50,
    );
  });

  it('claims each clone for an hour before touching it', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1')]);

    await reconciler.reconcile(NOW);

    expect(repo.claimRetiredClone).toHaveBeenCalledWith(
      row('v1'),
      new Date(NOW),
    );
  });

  it('skips a clone another instance claimed first', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1')]);
    repo.claimRetiredClone.mockResolvedValue(false);

    const summary = await reconciler.reconcile(NOW);

    expect(provider.deleteVoice).not.toHaveBeenCalled();
    expect(repo.forgetRetiredClone).not.toHaveBeenCalled();
    expect(summary).toEqual({ deleted: 0, kept: 0, failed: 0 });
  });

  it('checks for use only after it has claimed the clone', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1')]);

    await reconciler.reconcile(NOW);

    const claimed = repo.claimRetiredClone.mock.invocationCallOrder[0];
    expect(
      repo.isElevenLabsIdUsedByAnotherVoice.mock.invocationCallOrder[0],
    ).toBeGreaterThan(claimed);
    expect(repo.isVoiceSelected.mock.invocationCallOrder[0]).toBeGreaterThan(
      claimed,
    );
  });

  it('never deletes the clone of a built-in voice, and stops tracking it', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1', SYSTEM_CLONE)]);

    const summary = await reconciler.reconcile(NOW);

    expect(provider.deleteVoice).not.toHaveBeenCalled();
    expect(repo.forgetRetiredClone).toHaveBeenCalledWith('v1', SYSTEM_CLONE);
    expect(summary).toEqual({ deleted: 0, kept: 1, failed: 0 });
  });

  it('never deletes a clone another live voice carries, and stops tracking it', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1')]);
    repo.isElevenLabsIdUsedByAnotherVoice.mockResolvedValue(true);

    const summary = await reconciler.reconcile(NOW);

    expect(repo.isElevenLabsIdUsedByAnotherVoice).toHaveBeenCalledWith(
      'clone-v1',
      'v1',
    );
    expect(provider.deleteVoice).not.toHaveBeenCalled();
    expect(repo.forgetRetiredClone).toHaveBeenCalledWith('v1', 'clone-v1');
    expect(summary).toEqual({ deleted: 0, kept: 1, failed: 0 });
  });

  it('keeps the clone of a voice someone still selects, for a later run', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1')]);
    repo.isVoiceSelected.mockResolvedValue(true);

    const summary = await reconciler.reconcile(NOW);

    expect(repo.isVoiceSelected).toHaveBeenCalledWith('v1');
    expect(provider.deleteVoice).not.toHaveBeenCalled();
    expect(repo.forgetRetiredClone).not.toHaveBeenCalled();
    expect(summary).toEqual({ deleted: 0, kept: 1, failed: 0 });
  });

  it('keeps tracking a clone ElevenLabs failed to delete, and carries on', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1'), row('v2')]);
    provider.deleteVoice
      .mockRejectedValueOnce(new Error('elevenlabs down'))
      .mockResolvedValueOnce(undefined);

    const summary = await reconciler.reconcile(NOW);

    expect(repo.forgetRetiredClone).not.toHaveBeenCalledWith('v1', 'clone-v1');
    expect(repo.forgetRetiredClone).toHaveBeenCalledWith('v2', 'clone-v2');
    expect(summary).toEqual({ deleted: 1, kept: 0, failed: 1 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('clone-v1'));
  });

  it('carries on when a use check fails', async () => {
    repo.findRetiredClones.mockResolvedValue([row('v1'), row('v2')]);
    repo.isVoiceSelected.mockRejectedValueOnce(new Error('db down'));

    const summary = await reconciler.reconcile(NOW);

    expect(provider.deleteVoice).toHaveBeenCalledTimes(1);
    expect(provider.deleteVoice).toHaveBeenCalledWith('clone-v2');
    expect(summary).toEqual({ deleted: 1, kept: 0, failed: 1 });
  });

  it('survives a scheduled run in which the clones cannot be listed', async () => {
    repo.findRetiredClones.mockRejectedValue(new Error('db down'));

    await expect(reconciler.reconcileOnSchedule()).resolves.toBeUndefined();

    expect(provider.deleteVoice).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });
});
