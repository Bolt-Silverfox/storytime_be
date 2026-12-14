import { SessionRevokedError } from '@/prisma/live-session';
import { Test, TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { VoiceLibraryService } from './voice-library.service';
import { VoiceResponseMapper } from './voice-response.mapper';
import { ElevenLabsTTSProvider } from '../providers/eleven-labs-tts.provider';
import { VOICE_REPOSITORY, IVoiceRepository } from '../repositories';
import { CircuitBreakerService } from '@/shared/services/circuit-breaker.service';
import { UploadService } from '@/upload/upload.service';
import { SubscriptionService } from '@/subscription/subscription.service';
import { MAX_CUSTOM_VOICES_PER_USER, VOICE_CONFIG } from '../voice.constants';
import { VoiceType } from '../dto/voice.dto';

const mockVoiceRepository: Record<keyof IVoiceRepository, jest.Mock> = {
  createVoice: jest.fn(),
  createVoiceReturningId: jest.fn(),
  findManyByUserNotDeleted: jest.fn(),
  findFirstByUserAndElevenLabsId: jest.fn(),
  findSystemVoiceByElevenLabsId: jest.fn(),
  findFirstByIdNotDeleted: jest.fn(),
  findSystemVoicesByElevenLabsIds: jest.fn(),
  findUniqueByIdNotDeleted: jest.fn(),
  findSystemVoiceIdByElevenLabsId: jest.fn(),
  findVoiceIdElevenLabsPairs: jest.fn(),
  findElevenLabsIdById: jest.fn(),
  createUploadedVoiceWithinCap: jest.fn(),
  completeUploadedVoice: jest.fn(),
  isSessionLive: jest.fn().mockResolvedValue(true),
  updateVoice: jest.fn(),
  hardDeleteVoice: jest.fn(),
  retireUnreleasedClone: jest.fn(),
  findRetiredClones: jest.fn(),
  claimRetiredClone: jest.fn(),
  forgetRetiredClone: jest.fn(),
  isVoiceSelected: jest.fn(),
  findByIdAndUser: jest.fn(),
  softDeleteOwnedIfUnreferenced: jest.fn(),
  clearElevenLabsVoiceId: jest.fn(),
  isElevenLabsIdUsedByAnotherVoice: jest.fn(),
  isElevenLabsIdOfUploadedVoice: jest.fn(),
};

const mockSubscriptionService = { isPremiumUser: jest.fn() };
const mockUploadService = {
  uploadFile: jest.fn(),
  deleteImage: jest.fn(),
  releaseRecorded: jest.fn(),
};

const mockConfigService = {
  get: jest.fn(),
};

const mockHttpService = {
  get: jest.fn(),
};

const mockElevenLabsProvider = {
  addVoice: jest.fn(),
  deleteVoice: jest.fn(),
  getVoices: jest.fn(),
};

// Controllable fake breaker so we can drive OPEN vs CLOSED per-test.
const mockBreaker = {
  name: 'voice-library',
  canExecute: jest.fn().mockReturnValue(true),
  recordSuccess: jest.fn(),
  recordFailure: jest.fn(),
};

const mockCbService = {
  getBreaker: jest.fn().mockReturnValue(mockBreaker),
};

describe('VoiceLibraryService', () => {
  let service: VoiceLibraryService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockBreaker.canExecute.mockReturnValue(true);
    mockVoiceRepository.isElevenLabsIdOfUploadedVoice.mockResolvedValue(false);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VoiceLibraryService,
        VoiceResponseMapper,
        { provide: VOICE_REPOSITORY, useValue: mockVoiceRepository },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: HttpService, useValue: mockHttpService },
        { provide: ElevenLabsTTSProvider, useValue: mockElevenLabsProvider },
        { provide: CircuitBreakerService, useValue: mockCbService },
        { provide: SubscriptionService, useValue: mockSubscriptionService },
        { provide: UploadService, useValue: mockUploadService },
      ],
    }).compile();

    service = module.get<VoiceLibraryService>(VoiceLibraryService);
  });

  describe('findOrCreateElevenLabsVoice resilience', () => {
    const UNKNOWN_ID = 'test-unknown-eleven-id';
    const USER_ID = 'user-1';

    beforeEach(() => {
      // No local match → force the ElevenLabs HTTP fetch path.
      mockVoiceRepository.findFirstByUserAndElevenLabsId.mockResolvedValue(
        null,
      );
      mockVoiceRepository.createVoice.mockResolvedValue({ id: 'new-voice-id' });
      mockConfigService.get.mockReturnValue('fake-key');
    });

    it('retries a transient failure then surfaces to the existing fallback', async () => {
      // Every attempt fails with a retryable 503.
      mockHttpService.get.mockReturnValue(throwError(() => ({ status: 503 })));

      const result = await service.findOrCreateElevenLabsVoice(
        UNKNOWN_ID,
        USER_ID,
      );

      // Retried: 1 initial + 2 retries = 3 calls (> 1 proves retry happened).
      expect(mockHttpService.get.mock.calls.length).toBeGreaterThan(1);
      // Existing behavior preserved: falls back and still persists the voice.
      expect(mockVoiceRepository.createVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Imported ElevenLabs Voice',
          elevenLabsVoiceId: UNKNOWN_ID,
        }),
      );
      expect(result).toEqual({ id: 'new-voice-id' });
    });

    it('fast-fails when the breaker is OPEN without calling httpService', async () => {
      mockBreaker.canExecute.mockReturnValue(false);

      const result = await service.findOrCreateElevenLabsVoice(
        UNKNOWN_ID,
        USER_ID,
      );

      // Breaker OPEN → external call is never attempted.
      expect(mockHttpService.get).not.toHaveBeenCalled();
      // CircuitOpenError translated into the existing graceful fallback.
      expect(mockVoiceRepository.createVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Imported ElevenLabs Voice',
          elevenLabsVoiceId: UNKNOWN_ID,
        }),
      );
      expect(result).toEqual({ id: 'new-voice-id' });
    });

    it('uses the fetched voice details on a successful response', async () => {
      mockHttpService.get.mockReturnValue(
        of({
          status: 200,
          data: { name: 'Harry', preview_url: 'https://preview/harry.mp3' },
        }),
      );

      const result = await service.findOrCreateElevenLabsVoice(
        UNKNOWN_ID,
        USER_ID,
      );

      expect(mockHttpService.get).toHaveBeenCalledTimes(1);
      expect(mockVoiceRepository.createVoice).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Harry',
          url: 'https://preview/harry.mp3',
          elevenLabsVoiceId: UNKNOWN_ID,
        }),
      );
      expect(result).toEqual({ id: 'new-voice-id' });
    });
  });

  describe('uploadVoiceFile', () => {
    const file = { buffer: Buffer.from('audio') } as Express.Multer.File;
    const dto = { name: 'Dad' };
    const owner = { userId: 'user-1', exempt: false };
    const reserved = {
      id: 'v1',
      userId: 'user-1',
      name: 'Dad',
      type: 'uploaded',
    };

    beforeEach(() => {
      mockSubscriptionService.isPremiumUser.mockResolvedValue(true);
      mockVoiceRepository.createUploadedVoiceWithinCap.mockResolvedValue(
        reserved,
      );
      mockUploadService.uploadFile.mockResolvedValue({
        secure_url: 'https://cdn/x.mp3',
        public_id: 'storytime/x',
        resource_type: 'video',
      });
      mockElevenLabsProvider.deleteVoice.mockResolvedValue(undefined);
      mockUploadService.deleteImage.mockResolvedValue(undefined);
      mockElevenLabsProvider.addVoice.mockResolvedValue('el-1');
      mockVoiceRepository.completeUploadedVoice.mockResolvedValue({
        ...reserved,
        url: 'https://cdn/x.mp3',
        elevenLabsVoiceId: 'el-1',
      });
      mockVoiceRepository.hardDeleteVoice.mockResolvedValue(undefined);
      mockVoiceRepository.retireUnreleasedClone.mockResolvedValue(undefined);
      mockVoiceRepository.isSessionLive.mockResolvedValue(true);
    });

    it('rejects a non-premium user with 403 before any upload, clone or write', async () => {
      mockSubscriptionService.isPremiumUser.mockResolvedValue(false);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow(ForbiddenException);

      expect(
        mockVoiceRepository.createUploadedVoiceWithinCap,
      ).not.toHaveBeenCalled();
      expect(mockUploadService.uploadFile).not.toHaveBeenCalled();
      expect(mockElevenLabsProvider.addVoice).not.toHaveBeenCalled();
    });

    it('answers session revoked instead of 403 to a non-premium caller whose session was revoked', async () => {
      mockSubscriptionService.isPremiumUser.mockResolvedValue(false);
      mockVoiceRepository.isSessionLive.mockResolvedValue(false);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBeInstanceOf(SessionRevokedError);
      expect(mockVoiceRepository.isSessionLive).toHaveBeenCalledWith({
        userId: 'user-1',
        sessionId: 'session-1',
      });
    });

    it('keeps the 403 for a non-premium caller when the session lookup fails', async () => {
      mockSubscriptionService.isPremiumUser.mockResolvedValue(false);
      mockVoiceRepository.isSessionLive.mockRejectedValue(new Error('db down'));

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow(ForbiddenException);
    });

    it('answers session revoked when the subscription lookup fails after the session was revoked', async () => {
      mockSubscriptionService.isPremiumUser.mockRejectedValue(
        new Error('billing down'),
      );
      mockVoiceRepository.isSessionLive.mockResolvedValue(false);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBeInstanceOf(SessionRevokedError);
    });

    it('keeps the subscription lookup error while the session is live', async () => {
      mockSubscriptionService.isPremiumUser.mockRejectedValue(
        new Error('billing down'),
      );

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow('billing down');
      expect(
        mockVoiceRepository.createUploadedVoiceWithinCap,
      ).not.toHaveBeenCalled();
    });

    it('answers session revoked when the reservation fails after the session was revoked', async () => {
      mockVoiceRepository.createUploadedVoiceWithinCap.mockRejectedValue(
        new Error('lock timeout'),
      );
      mockVoiceRepository.isSessionLive.mockResolvedValue(false);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBeInstanceOf(SessionRevokedError);
      expect(mockVoiceRepository.hardDeleteVoice).not.toHaveBeenCalled();
      expect(mockUploadService.uploadFile).not.toHaveBeenCalled();
    });

    it('keeps the reservation error when the session lookup fails', async () => {
      mockVoiceRepository.createUploadedVoiceWithinCap.mockRejectedValue(
        new Error('lock timeout'),
      );
      mockVoiceRepository.isSessionLive.mockRejectedValue(new Error('db down'));

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow('lock timeout');
      expect(mockVoiceRepository.hardDeleteVoice).not.toHaveBeenCalled();
    });

    it('reserves a slot under the premium cap, then uploads, clones and stores the voice', async () => {
      const result = await service.uploadVoiceFile(
        owner,
        'session-1',
        file,
        dto,
      );

      expect(
        mockVoiceRepository.createUploadedVoiceWithinCap,
      ).toHaveBeenCalledWith(
        { userId: 'user-1', sessionId: 'session-1' },
        expect.objectContaining({ userId: 'user-1', name: 'Dad' }),
        MAX_CUSTOM_VOICES_PER_USER,
      );
      expect(mockUploadService.uploadFile).toHaveBeenCalledWith(file, owner);
      expect(mockVoiceRepository.completeUploadedVoice).toHaveBeenCalledWith(
        { userId: 'user-1', sessionId: 'session-1' },
        'v1',
        {
          url: 'https://cdn/x.mp3',
          publicId: 'storytime/x',
          elevenLabsVoiceId: 'el-1',
        },
      );
      expect(result.cloudinary).toEqual({
        url: 'https://cdn/x.mp3',
        publicId: 'storytime/x',
      });
      expect(result.voice.id).toBe('v1');
    });

    it('returns 403 and does not upload when the cap is already reached', async () => {
      mockVoiceRepository.createUploadedVoiceWithinCap.mockResolvedValue(null);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow(ForbiddenException);

      expect(mockUploadService.uploadFile).not.toHaveBeenCalled();
      expect(mockElevenLabsProvider.addVoice).not.toHaveBeenCalled();
    });

    it('answers session revoked instead of the cap 403 when the session was revoked', async () => {
      mockVoiceRepository.createUploadedVoiceWithinCap.mockResolvedValue(null);
      mockVoiceRepository.isSessionLive.mockResolvedValue(false);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBeInstanceOf(SessionRevokedError);
    });

    it('deletes the Cloudinary file and the reserved row when the clone fails', async () => {
      mockElevenLabsProvider.addVoice.mockRejectedValue(new Error('boom'));

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow(InternalServerErrorException);

      expect(mockUploadService.deleteImage).toHaveBeenCalledWith(
        'storytime/x',
        'video',
      );
      expect(mockVoiceRepository.hardDeleteVoice).toHaveBeenCalledWith('v1');
      expect(mockVoiceRepository.completeUploadedVoice).not.toHaveBeenCalled();
      expect(mockElevenLabsProvider.deleteVoice).not.toHaveBeenCalled();
    });

    it('deletes the Cloudinary file with the resource type it was uploaded as', async () => {
      mockUploadService.uploadFile.mockResolvedValue({
        secure_url: 'https://cdn/x.png',
        public_id: 'storytime/x',
        resource_type: 'image',
      });
      mockElevenLabsProvider.addVoice.mockRejectedValue(new Error('boom'));

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow(InternalServerErrorException);

      expect(mockUploadService.deleteImage).toHaveBeenCalledWith(
        'storytime/x',
        'image',
      );
    });

    it('deletes the cloned ElevenLabs voice, the file and the row when saving the voice fails', async () => {
      const failure = new Error('db down');
      mockVoiceRepository.completeUploadedVoice.mockRejectedValue(failure);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBe(failure);

      expect(mockElevenLabsProvider.deleteVoice).toHaveBeenCalledWith('el-1');
      expect(mockUploadService.deleteImage).toHaveBeenCalledWith(
        'storytime/x',
        'video',
      );
      expect(mockVoiceRepository.hardDeleteVoice).toHaveBeenCalledWith('v1');
      expect(mockVoiceRepository.retireUnreleasedClone).not.toHaveBeenCalled();
    });

    it('keeps the reserved row as the record of a clone it could not delete, and reports the original error', async () => {
      const failure = new Error('db down');
      mockVoiceRepository.completeUploadedVoice.mockRejectedValue(failure);
      mockElevenLabsProvider.deleteVoice.mockRejectedValue(
        new Error('elevenlabs down'),
      );
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBe(failure);

      expect(logged).toHaveBeenCalledWith(expect.stringContaining('el-1'));
      expect(mockVoiceRepository.retireUnreleasedClone).toHaveBeenCalledWith(
        'v1',
        'el-1',
      );
      expect(mockVoiceRepository.hardDeleteVoice).not.toHaveBeenCalled();
      logged.mockRestore();
    });

    it('logs and still reports the original error when keeping that record fails', async () => {
      const failure = new Error('db down');
      mockVoiceRepository.completeUploadedVoice.mockRejectedValue(failure);
      mockElevenLabsProvider.deleteVoice.mockRejectedValue(
        new Error('elevenlabs down'),
      );
      mockVoiceRepository.retireUnreleasedClone.mockRejectedValueOnce(
        new Error('row gone'),
      );
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBe(failure);

      expect(logged).toHaveBeenCalledWith(expect.stringContaining('row gone'));
      logged.mockRestore();
    });

    it('still releases the reserved row and reports the clone failure when Cloudinary cleanup fails', async () => {
      mockElevenLabsProvider.addVoice.mockRejectedValue(new Error('boom'));
      mockUploadService.deleteImage.mockRejectedValue(new Error('cdn down'));

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow('Voice cloning failed');

      expect(mockVoiceRepository.hardDeleteVoice).toHaveBeenCalledWith('v1');
    });

    it('answers session revoked when the clone fails after the session was revoked', async () => {
      mockElevenLabsProvider.addVoice.mockRejectedValue(new Error('boom'));
      mockVoiceRepository.isSessionLive.mockResolvedValue(false);

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBeInstanceOf(SessionRevokedError);

      expect(mockVoiceRepository.isSessionLive).toHaveBeenCalledWith({
        userId: 'user-1',
        sessionId: 'session-1',
      });
      expect(mockVoiceRepository.hardDeleteVoice).toHaveBeenCalledWith('v1');
    });

    it('keeps the clone failure when the session lookup fails', async () => {
      mockElevenLabsProvider.addVoice.mockRejectedValue(new Error('boom'));
      mockVoiceRepository.isSessionLive.mockRejectedValue(new Error('db down'));

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('charges an admin upload as exempt from the upload quota', async () => {
      const admin = { userId: 'admin-1', exempt: true };

      await service.uploadVoiceFile(admin, 'session-a', file, dto);

      expect(mockUploadService.uploadFile).toHaveBeenCalledWith(file, admin);
    });

    it('answers 413 at the upload quota without cloning and releases the reserved row', async () => {
      mockUploadService.uploadFile.mockRejectedValue(
        new PayloadTooLargeException({ error: 'UPLOAD_QUOTA_EXCEEDED' }),
      );

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);

      expect(mockElevenLabsProvider.addVoice).not.toHaveBeenCalled();
      expect(mockUploadService.deleteImage).not.toHaveBeenCalled();
      expect(mockVoiceRepository.hardDeleteVoice).toHaveBeenCalledWith('v1');
    });

    it('releases the reserved row when the Cloudinary upload itself fails', async () => {
      mockUploadService.uploadFile.mockRejectedValue(new Error('cdn down'));

      await expect(
        service.uploadVoiceFile(owner, 'session-1', file, dto),
      ).rejects.toThrow();

      expect(mockVoiceRepository.hardDeleteVoice).toHaveBeenCalledWith('v1');
      expect(mockUploadService.deleteImage).not.toHaveBeenCalled();
    });
  });

  describe('registering an ElevenLabs id', () => {
    const USER_ID = 'user-1';
    const CLONE_ID = 'clone-of-an-uploaded-voice';
    const SYSTEM_ID = VOICE_CONFIG[VoiceType.MILO].elevenLabsId;
    const idIsOfAnUploadedVoice = (id: string) =>
      mockVoiceRepository.isElevenLabsIdOfUploadedVoice.mockImplementation(
        (candidate: string) => Promise.resolve(candidate === id),
      );

    beforeEach(() => {
      mockVoiceRepository.findFirstByUserAndElevenLabsId.mockResolvedValue(
        null,
      );
      mockVoiceRepository.createVoice.mockImplementation(
        (data: { name: string; type: string; elevenLabsVoiceId: string }) =>
          Promise.resolve({ id: 'new-voice-id', ...data }),
      );
      mockHttpService.get.mockReturnValue(
        of({ status: 200, data: { name: 'Harry', preview_url: null } }),
      );
    });

    describe('by hand', () => {
      it("refuses an uploaded voice's clone id and creates nothing", async () => {
        idIsOfAnUploadedVoice(CLONE_ID);

        await expect(
          service.createElevenLabsVoice(USER_ID, {
            name: 'Mine now',
            elevenLabsVoiceId: CLONE_ID,
          }),
        ).rejects.toThrow(ConflictException);
        expect(mockVoiceRepository.createVoice).not.toHaveBeenCalled();
      });

      it('registers an id no uploaded voice carries', async () => {
        idIsOfAnUploadedVoice(CLONE_ID);

        const voice = await service.createElevenLabsVoice(USER_ID, {
          name: 'Robot',
          elevenLabsVoiceId: 'fresh-id',
        });

        expect(voice).toMatchObject({
          id: 'new-voice-id',
          name: 'Robot',
          type: 'elevenlabs',
          elevenLabsVoiceId: 'fresh-id',
        });
        expect(mockVoiceRepository.createVoice).toHaveBeenCalledWith({
          userId: USER_ID,
          name: 'Robot',
          type: 'elevenlabs',
          elevenLabsVoiceId: 'fresh-id',
        });
      });

      it('registers a built-in voice id as before', async () => {
        idIsOfAnUploadedVoice(CLONE_ID);

        const voice = await service.createElevenLabsVoice(USER_ID, {
          name: 'Lily',
          elevenLabsVoiceId: SYSTEM_ID,
        });

        expect(voice.elevenLabsVoiceId).toBe(SYSTEM_ID);
      });
    });

    describe('through a kid update', () => {
      it("refuses an uploaded voice's clone id without asking ElevenLabs about it", async () => {
        idIsOfAnUploadedVoice(CLONE_ID);

        await expect(
          service.findOrCreateElevenLabsVoice(CLONE_ID, USER_ID),
        ).rejects.toThrow(ConflictException);
        expect(mockHttpService.get).not.toHaveBeenCalled();
        expect(mockVoiceRepository.createVoice).not.toHaveBeenCalled();
      });

      it("returns the user's own live voice that carries the id", async () => {
        idIsOfAnUploadedVoice(CLONE_ID);
        mockVoiceRepository.findFirstByUserAndElevenLabsId.mockResolvedValue({
          id: 'own-uploaded-voice',
        });

        expect(
          await service.findOrCreateElevenLabsVoice(CLONE_ID, USER_ID),
        ).toEqual({ id: 'own-uploaded-voice' });
        expect(mockVoiceRepository.createVoice).not.toHaveBeenCalled();
      });

      it('registers an id no uploaded voice carries', async () => {
        idIsOfAnUploadedVoice(CLONE_ID);

        expect(
          await service.findOrCreateElevenLabsVoice('fresh-id', USER_ID),
        ).toEqual({ id: 'new-voice-id' });
      });

      it('registers a built-in voice id as before', async () => {
        idIsOfAnUploadedVoice(CLONE_ID);

        expect(
          await service.findOrCreateElevenLabsVoice(SYSTEM_ID, USER_ID),
        ).toEqual({ id: 'new-voice-id' });
        expect(mockVoiceRepository.createVoice).toHaveBeenCalledWith(
          expect.objectContaining({ elevenLabsVoiceId: SYSTEM_ID }),
        );
      });
    });
  });

  describe('deleteVoice', () => {
    const VOICE_ID = 'voice-1';
    const owned = (over: Record<string, unknown> = {}) => ({
      id: VOICE_ID,
      userId: 'user-1',
      publicId: 'storytime/v',
      isDeleted: false,
      ...over,
    });
    const steps: string[] = [];

    beforeEach(() => {
      steps.length = 0;
      mockVoiceRepository.findByIdAndUser.mockImplementation(
        (id: string, userId: string) =>
          Promise.resolve(
            id === VOICE_ID && userId === 'user-1' ? owned() : null,
          ),
      );
      mockVoiceRepository.findFirstByIdNotDeleted.mockResolvedValue(null);
      mockSubscriptionService.isPremiumUser.mockResolvedValue(false);
      mockVoiceRepository.isElevenLabsIdUsedByAnotherVoice.mockResolvedValue(
        false,
      );
      mockElevenLabsProvider.deleteVoice.mockImplementation(() => {
        steps.push('deleteClone');
        return Promise.resolve();
      });
      mockVoiceRepository.clearElevenLabsVoiceId.mockImplementation(() => {
        steps.push('clearCloneId');
        return Promise.resolve();
      });
      mockUploadService.releaseRecorded.mockImplementation(() => {
        steps.push('release');
        return Promise.resolve(true);
      });
      mockVoiceRepository.softDeleteOwnedIfUnreferenced.mockImplementation(
        () => {
          steps.push('softDelete');
          return Promise.resolve(true);
        },
      );
    });

    const expectUntouched = () => {
      expect(mockUploadService.releaseRecorded).not.toHaveBeenCalled();
      expect(
        mockVoiceRepository.softDeleteOwnedIfUnreferenced,
      ).not.toHaveBeenCalled();
    };

    it("soft-deletes the voice, then frees its sample's storage", async () => {
      await service.deleteVoice('user-1', VOICE_ID);

      expect(
        mockVoiceRepository.softDeleteOwnedIfUnreferenced,
      ).toHaveBeenCalledWith(VOICE_ID, 'user-1', {
        releaseOwnersFreeTierLock: false,
      });
      expect(mockUploadService.releaseRecorded).toHaveBeenCalledWith(
        'storytime/v',
        'user-1',
      );
      expect(steps).toEqual(['softDelete', 'release']);
    });

    it("releases a paid owner's leftover free-tier lock on the voice", async () => {
      mockSubscriptionService.isPremiumUser.mockResolvedValue(true);

      await service.deleteVoice('user-1', VOICE_ID);

      expect(mockSubscriptionService.isPremiumUser).toHaveBeenCalledWith(
        'user-1',
      );
      expect(
        mockVoiceRepository.softDeleteOwnedIfUnreferenced,
      ).toHaveBeenCalledWith(VOICE_ID, 'user-1', {
        releaseOwnersFreeTierLock: true,
      });
    });

    it('soft-deletes a voice that has no recorded sample without touching storage', async () => {
      mockVoiceRepository.findByIdAndUser.mockResolvedValue(
        owned({ publicId: null }),
      );

      await service.deleteVoice('user-1', VOICE_ID);

      expect(steps).toEqual(['softDelete']);
    });

    it('answers not found for an unknown voice', async () => {
      await expect(
        service.deleteVoice('user-1', 'other-voice'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expectUntouched();
    });

    it("answers not found for another user's voice", async () => {
      await expect(
        service.deleteVoice('user-2', VOICE_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
      expectUntouched();
    });

    it('refuses a voice that is still selected, keeping its sample', async () => {
      mockVoiceRepository.softDeleteOwnedIfUnreferenced.mockResolvedValue(
        false,
      );
      mockVoiceRepository.findFirstByIdNotDeleted.mockResolvedValue(owned());

      await expect(
        service.deleteVoice('user-1', VOICE_ID),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mockUploadService.releaseRecorded).not.toHaveBeenCalled();
    });

    it('reports the failure when freeing the sample fails', async () => {
      mockUploadService.releaseRecorded.mockRejectedValue(
        new Error('cdn down'),
      );

      await expect(service.deleteVoice('user-1', VOICE_ID)).rejects.toThrow(
        'cdn down',
      );
    });

    it('frees the sample on a retry after the voice was already deleted', async () => {
      mockVoiceRepository.findByIdAndUser.mockResolvedValue(
        owned({ isDeleted: true }),
      );

      await service.deleteVoice('user-1', VOICE_ID);

      expect(steps).toEqual(['release']);
    });

    it('answers not found for a deleted voice with nothing left to free', async () => {
      mockVoiceRepository.findByIdAndUser.mockResolvedValue(
        owned({ isDeleted: true }),
      );
      mockUploadService.releaseRecorded.mockResolvedValue(false);

      await expect(
        service.deleteVoice('user-1', VOICE_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('answers not found for a deleted voice that never had a sample', async () => {
      mockVoiceRepository.findByIdAndUser.mockResolvedValue(
        owned({ isDeleted: true, publicId: null }),
      );

      await expect(
        service.deleteVoice('user-1', VOICE_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
      expectUntouched();
    });

    it('still frees the sample when a concurrent request deleted the voice first', async () => {
      mockVoiceRepository.softDeleteOwnedIfUnreferenced.mockResolvedValue(
        false,
      );

      await service.deleteVoice('user-1', VOICE_ID);

      expect(mockUploadService.releaseRecorded).toHaveBeenCalledWith(
        'storytime/v',
        'user-1',
      );
    });

    describe('ElevenLabs clone', () => {
      const CLONE_ID = 'clone-abc';
      const cloned = (over: Record<string, unknown> = {}) =>
        owned({ type: 'uploaded', elevenLabsVoiceId: CLONE_ID, ...over });

      beforeEach(() => {
        mockVoiceRepository.findByIdAndUser.mockResolvedValue(cloned());
      });

      const expectCloneUntouched = () => {
        expect(mockElevenLabsProvider.deleteVoice).not.toHaveBeenCalled();
        expect(
          mockVoiceRepository.clearElevenLabsVoiceId,
        ).not.toHaveBeenCalled();
      };

      it('deletes the clone made from the sample and forgets its id', async () => {
        await service.deleteVoice('user-1', VOICE_ID);

        expect(mockElevenLabsProvider.deleteVoice).toHaveBeenCalledWith(
          CLONE_ID,
        );
        expect(mockVoiceRepository.clearElevenLabsVoiceId).toHaveBeenCalledWith(
          VOICE_ID,
          'user-1',
        );
        expect(steps).toEqual([
          'softDelete',
          'release',
          'deleteClone',
          'clearCloneId',
        ]);
      });

      it('fails the delete and keeps the clone id when ElevenLabs fails', async () => {
        mockElevenLabsProvider.deleteVoice.mockRejectedValue(
          new Error('Status code: 500'),
        );

        await expect(
          service.deleteVoice('user-1', VOICE_ID),
        ).rejects.toBeInstanceOf(InternalServerErrorException);
        expect(
          mockVoiceRepository.clearElevenLabsVoiceId,
        ).not.toHaveBeenCalled();
      });

      it('does not echo the ElevenLabs error to the caller', async () => {
        mockElevenLabsProvider.deleteVoice.mockRejectedValue(
          new Error('Status code: 401 xi-api-key sk_secret'),
        );

        await expect(service.deleteVoice('user-1', VOICE_ID)).rejects.toThrow(
          'Voice deletion could not be completed. Please try again.',
        );
      });

      it('deletes the clone on a retry after the voice and sample are already gone', async () => {
        mockVoiceRepository.findByIdAndUser.mockResolvedValue(
          cloned({ isDeleted: true }),
        );
        mockUploadService.releaseRecorded.mockResolvedValue(false);

        await service.deleteVoice('user-1', VOICE_ID);

        expect(mockElevenLabsProvider.deleteVoice).toHaveBeenCalledWith(
          CLONE_ID,
        );
        expect(mockVoiceRepository.clearElevenLabsVoiceId).toHaveBeenCalledWith(
          VOICE_ID,
          'user-1',
        );
      });

      it('answers not found once the voice, sample and clone are all gone', async () => {
        mockVoiceRepository.findByIdAndUser.mockResolvedValue(
          cloned({ isDeleted: true, elevenLabsVoiceId: null }),
        );
        mockUploadService.releaseRecorded.mockResolvedValue(false);

        await expect(
          service.deleteVoice('user-1', VOICE_ID),
        ).rejects.toBeInstanceOf(NotFoundException);
        expectCloneUntouched();
      });

      it('keeps the clone when the voice is still selected', async () => {
        mockVoiceRepository.softDeleteOwnedIfUnreferenced.mockResolvedValue(
          false,
        );
        mockVoiceRepository.findFirstByIdNotDeleted.mockResolvedValue(cloned());

        await expect(
          service.deleteVoice('user-1', VOICE_ID),
        ).rejects.toBeInstanceOf(ConflictException);
        expectCloneUntouched();
      });

      it('never deletes an ElevenLabs voice the user only registered', async () => {
        mockVoiceRepository.findByIdAndUser.mockResolvedValue(
          cloned({ type: 'elevenlabs', publicId: null }),
        );

        await service.deleteVoice('user-1', VOICE_ID);

        expect(steps).toEqual(['softDelete']);
      });

      it('never deletes an ElevenLabs id that another live voice row still uses', async () => {
        mockVoiceRepository.isElevenLabsIdUsedByAnotherVoice.mockImplementation(
          (cloneId: string, voiceId: string) =>
            Promise.resolve(cloneId === CLONE_ID && voiceId === VOICE_ID),
        );

        await service.deleteVoice('user-1', VOICE_ID);

        expect(steps).toEqual(['softDelete', 'release']);
      });

      it('never deletes an ElevenLabs id of a built-in voice', async () => {
        mockVoiceRepository.findByIdAndUser.mockResolvedValue(
          cloned({
            elevenLabsVoiceId: VOICE_CONFIG[VoiceType.MILO].elevenLabsId,
          }),
        );

        await service.deleteVoice('user-1', VOICE_ID);

        expect(steps).toEqual(['softDelete', 'release']);
      });
    });
  });
});
