import { NotFoundException } from '@nestjs/common';
import { VoicePreferenceService } from './voice-preference.service';
import { VoiceResponseMapper } from './voice-response.mapper';
import type { IVoiceRepository, IVoiceUserRepository } from '../repositories';

describe('VoicePreferenceService.setPreferredVoice', () => {
  const voice = {
    id: 'voice-1',
    userId: 'user-1',
    name: 'Dad',
    type: 'uploaded',
    url: 'https://cdn/v.mp3',
    elevenLabsVoiceId: 'clone-1',
    voiceAvatar: null,
    isDeleted: false,
  };
  const voiceRepository = { findFirstByIdNotDeleted: jest.fn() };
  const userRepository = { updatePreferredVoiceWithInclude: jest.fn() };
  const service = new VoicePreferenceService(
    voiceRepository as unknown as IVoiceRepository,
    userRepository as unknown as IVoiceUserRepository,
    new VoiceResponseMapper(),
  );

  beforeEach(() => {
    voiceRepository.findFirstByIdNotDeleted.mockResolvedValue(voice);
  });

  it('returns the voice it stored as the preference', async () => {
    userRepository.updatePreferredVoiceWithInclude.mockResolvedValue({
      id: 'user-1',
      preferredVoice: voice,
    });

    const result = await service.setPreferredVoice(
      'user-1',
      { voiceId: 'voice-1' },
      'session-1',
    );

    expect(result.id).toBe('voice-1');
    expect(userRepository.updatePreferredVoiceWithInclude).toHaveBeenCalledWith(
      'user-1',
      'voice-1',
      'session-1',
    );
  });

  it("does not set another account's voice as the preference", async () => {
    voiceRepository.findFirstByIdNotDeleted.mockResolvedValue({
      ...voice,
      userId: 'user-2',
    });
    userRepository.updatePreferredVoiceWithInclude.mockClear();

    await expect(
      service.setPreferredVoice('user-1', { voiceId: 'voice-1' }, 'session-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(
      userRepository.updatePreferredVoiceWithInclude,
    ).not.toHaveBeenCalled();
  });

  it('sets a system voice found by id as the preference', async () => {
    const system = { ...voice, userId: null, type: 'elevenlabs' };
    voiceRepository.findFirstByIdNotDeleted.mockResolvedValue(system);
    userRepository.updatePreferredVoiceWithInclude.mockResolvedValue({
      id: 'user-1',
      preferredVoice: system,
    });

    const result = await service.setPreferredVoice(
      'user-1',
      { voiceId: 'voice-1' },
      'session-1',
    );

    expect(result.id).toBe('voice-1');
  });

  it('answers not found when the voice was deleted before the preference was written', async () => {
    userRepository.updatePreferredVoiceWithInclude.mockResolvedValue(null);

    await expect(
      service.setPreferredVoice('user-1', { voiceId: 'voice-1' }, 'session-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('VoicePreferenceService.assertSelectableVoice', () => {
  const voiceRepository = {
    findFirstByIdNotDeleted: jest.fn(),
    findSystemVoiceByElevenLabsId: jest.fn(),
  };
  const service = new VoicePreferenceService(
    voiceRepository as unknown as IVoiceRepository,
    {} as IVoiceUserRepository,
    new VoiceResponseMapper(),
  );

  it("rejects another account's voice", async () => {
    voiceRepository.findFirstByIdNotDeleted.mockResolvedValue({
      id: 'voice-1',
      userId: 'user-2',
    });

    await expect(
      service.assertSelectableVoice('user-1', 'voice-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("accepts the caller's own voice and system voices", async () => {
    voiceRepository.findFirstByIdNotDeleted.mockResolvedValueOnce({
      id: 'voice-1',
      userId: 'user-1',
    });
    voiceRepository.findFirstByIdNotDeleted.mockResolvedValueOnce({
      id: 'voice-2',
      userId: null,
    });

    await expect(
      service.assertSelectableVoice('user-1', 'voice-1'),
    ).resolves.toBeUndefined();
    await expect(
      service.assertSelectableVoice('user-1', 'voice-2'),
    ).resolves.toBeUndefined();
  });

  it('accepts a system voice key whose row is seeded only when the voice is locked', async () => {
    voiceRepository.findSystemVoiceByElevenLabsId.mockResolvedValue(null);

    await expect(
      service.assertSelectableVoice('user-1', 'NIMBUS'),
    ).resolves.toBeUndefined();
  });
});
