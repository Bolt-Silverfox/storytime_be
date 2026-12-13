import { Logger, NotFoundException } from '@nestjs/common';
import { VoiceRetirementListener } from './voice-retirement.listener';
import type { VoiceLibraryService } from '../services/voice-library.service';

describe('VoiceRetirementListener', () => {
  const deleteVoice = jest.fn();
  const listener = new VoiceRetirementListener({
    deleteVoice,
  } as unknown as VoiceLibraryService);
  let warn: jest.SpyInstance;

  beforeEach(() => {
    deleteVoice.mockReset();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  afterEach(() => warn.mockRestore());

  it('stays quiet about a voice with nothing left to delete', async () => {
    deleteVoice.mockRejectedValue(new NotFoundException('Voice not found'));

    await listener.releaseRetiredVoices({ userId: 'u-1', voiceIds: ['v-1'] });

    expect(warn).not.toHaveBeenCalled();
  });

  it('warns about a failed delete and still deletes the next voice', async () => {
    deleteVoice
      .mockRejectedValueOnce(new Error('cdn down'))
      .mockResolvedValueOnce(undefined);

    await listener.releaseRetiredVoices({
      userId: 'u-1',
      voiceIds: ['v-1', 'v-2'],
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('v-1'));
    expect(deleteVoice).toHaveBeenCalledWith('u-1', 'v-2');
  });
});
