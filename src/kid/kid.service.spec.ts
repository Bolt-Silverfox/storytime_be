import { Test, TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ConflictException,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { KidService } from './kid.service';
import { KID_REPOSITORY } from './repositories/kid.repository.interface';
import { VoiceService } from '../voice/voice.service';

const mockKidRepository = {
  create: jest.fn(),
  createMany: jest.fn(),
  findAllByParentId: jest.fn(),
  findById: jest.fn(),
  findByIdNotDeleted: jest.fn(),
  findByIdWithFullRelations: jest.fn(),
  findUserByIdNotDeleted: jest.fn(),
  findVoiceById: jest.fn(),
  countParentRecommendations: jest.fn().mockResolvedValue(0),
  update: jest.fn(),
  softDelete: jest.fn(),
  hardDelete: jest.fn(),
  restore: jest.fn(),
};

const mockVoiceService = {
  findOrCreateElevenLabsVoice: jest.fn(),
};

const mockSharedStore = {
  get: jest.fn(),
  set: jest.fn(),
};

const mockCacheManager = {
  get: jest.fn().mockResolvedValue(null),
  set: jest.fn(),
  del: jest.fn(),
  stores: [mockSharedStore],
};

const mockEventEmitter = {
  emit: jest.fn(),
};

describe('KidService', () => {
  let service: KidService;
  let repo: typeof mockKidRepository;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        KidService,
        { provide: KID_REPOSITORY, useValue: mockKidRepository },
        { provide: VoiceService, useValue: mockVoiceService },
        { provide: CACHE_MANAGER, useValue: mockCacheManager },
        { provide: EventEmitter2, useValue: mockEventEmitter },
      ],
    }).compile();

    service = module.get<KidService>(KidService);
    repo = module.get(KID_REPOSITORY);
    jest.clearAllMocks();
    mockCacheManager.get.mockResolvedValue(null);
    mockSharedStore.get.mockResolvedValue(undefined);
    mockSharedStore.set.mockResolvedValue(true);
    repo.countParentRecommendations.mockResolvedValue(0);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createKid', () => {
    it('should create a kid', async () => {
      const dto = { name: 'Alex', ageRange: '5-8', avatarId: 'avatar-1' };
      const userId = 'user-1';
      const created = { id: 'kid-1', ...dto, parentId: userId };

      repo.create.mockResolvedValue(created);

      const result = await service.createKid(userId, dto);
      expect(result).toEqual({ ...created, preferredVoiceId: undefined });
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: dto.name,
          parentId: userId,
          avatarId: dto.avatarId,
        }),
      );
    });
  });

  describe('findAllByUser', () => {
    it('should return array of kids from the repository', async () => {
      const userId = 'user-1';
      const kids = [{ id: 'kid-1', parentId: userId, preferredVoiceId: null }];

      repo.findAllByParentId.mockResolvedValue(kids);

      const result = await service.findAllByUser(userId);
      expect(result).toEqual(kids);
      expect(repo.findAllByParentId).toHaveBeenCalledWith(userId);
    });

    it('reads the kids from the database without caching them when the shared cache is down', async () => {
      const kids = [
        { id: 'kid-1', parentId: 'user-1', preferredVoiceId: null },
      ];
      repo.findAllByParentId.mockResolvedValue(kids);
      mockSharedStore.set.mockResolvedValue(false);

      await expect(service.findAllByUser('user-1')).resolves.toEqual(kids);
      expect(mockCacheManager.set).not.toHaveBeenCalled();
    });

    it('reads the kids from the database when the list generation cannot be read', async () => {
      const kids = [
        { id: 'kid-1', parentId: 'user-1', preferredVoiceId: null },
      ];
      repo.findAllByParentId.mockResolvedValue(kids);
      mockSharedStore.get.mockRejectedValue(new SyntaxError('corrupt entry'));

      await expect(service.findAllByUser('user-1')).resolves.toEqual(kids);
      expect(mockCacheManager.set).not.toHaveBeenCalled();
    });

    it('still answers when the kid list cannot be cached', async () => {
      const kids = [
        { id: 'kid-1', parentId: 'user-1', preferredVoiceId: null },
      ];
      repo.findAllByParentId.mockResolvedValue(kids);
      mockCacheManager.set.mockRejectedValueOnce(new Error('cache down'));
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      try {
        await expect(service.findAllByUser('user-1')).resolves.toEqual(kids);
        expect(warn).toHaveBeenCalledWith(
          'Kid list cache write failed: cache down',
        );
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      ['reading', () => mockSharedStore.get],
      ['creating', () => mockSharedStore.set],
    ])(
      'reads the kids from the database without the cache when %s the list generation never finishes',
      async (_step, hanging) => {
        jest.useFakeTimers();
        try {
          const kids = [
            { id: 'kid-1', parentId: 'user-1', preferredVoiceId: null },
          ];
          repo.findAllByParentId.mockResolvedValue(kids);
          hanging().mockReturnValue(new Promise(() => undefined));

          const read = service.findAllByUser('user-1');
          await jest.advanceTimersByTimeAsync(1000);

          await expect(read).resolves.toEqual(kids);
          expect(mockCacheManager.get).not.toHaveBeenCalled();
          expect(mockCacheManager.set).not.toHaveBeenCalled();
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it('should return cached kids when present', async () => {
      const cached = [{ id: 'kid-cached' }];
      mockSharedStore.get.mockResolvedValue('generation-1');
      mockCacheManager.get.mockResolvedValue(cached);

      const result = await service.findAllByUser('user-1');
      expect(result).toEqual(cached);
      expect(repo.findAllByParentId).not.toHaveBeenCalled();
    });
  });

  describe('findOne', () => {
    it('should return a kid if found and owned by user', async () => {
      const kidId = 'kid-1';
      const userId = 'user-1';
      const mockKid = { id: kidId, parentId: userId };

      repo.findByIdWithFullRelations.mockResolvedValue(mockKid);

      const result = await service.findOne(kidId, userId);
      expect(result).toStrictEqual({
        ...mockKid,
        preferredVoiceId: undefined,
        recommendationStats: {
          total: 0,
        },
      });
    });

    it('should throw NotFoundException if kid not found', async () => {
      repo.findByIdWithFullRelations.mockResolvedValue(null);
      await expect(service.findOne('kid-1', 'user-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ForbiddenException if kid belongs to another user', async () => {
      repo.findByIdWithFullRelations.mockResolvedValue({
        id: 'kid-1',
        parentId: 'other-user',
      });
      await expect(service.findOne('kid-1', 'user-1')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('updateKid', () => {
    it('should update a kid', async () => {
      const kidId = 'kid-1';
      const userId = 'user-1';
      const dto = { name: 'Alex Updated' };
      const existingKid = { id: kidId, parentId: userId };
      const updatedKid = { ...existingKid, ...dto, preferredVoiceId: null };

      repo.findByIdNotDeleted.mockResolvedValue(existingKid);
      repo.update.mockResolvedValue(updatedKid);

      const result = await service.updateKid(kidId, userId, dto);
      expect(result).toEqual(updatedKid);
    });

    it('should throw NotFoundException if kid not found or access denied', async () => {
      repo.findByIdNotDeleted.mockResolvedValue(null);
      await expect(service.updateKid('kid-1', 'user-1', {})).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw NotFoundException if preferredVoiceId (UUID) is invalid', async () => {
      const kidId = 'kid-1';
      const userId = 'user-1';
      const dto = { preferredVoiceId: '00000000-0000-0000-0000-000000000000' };
      const existingKid = { id: kidId, parentId: userId };

      repo.findByIdNotDeleted.mockResolvedValue(existingKid);
      repo.findVoiceById.mockResolvedValue(null);

      await expect(service.updateKid(kidId, userId, dto)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("does not point a kid at another account's voice", async () => {
      repo.findByIdNotDeleted.mockResolvedValue({
        id: 'kid-1',
        parentId: 'user-1',
      });
      repo.findVoiceById.mockResolvedValue({
        id: '11111111-1111-1111-1111-111111111111',
        userId: 'user-2',
      });

      await expect(
        service.updateKid('kid-1', 'user-1', {
          preferredVoiceId: '11111111-1111-1111-1111-111111111111',
        }),
      ).rejects.toThrow(NotFoundException);
      expect(repo.update).not.toHaveBeenCalled();
    });

    it.each([
      ['a system voice', null],
      ["the parent's own voice", 'user-1'],
    ])('points a kid at %s', async (_label, owner) => {
      repo.findByIdNotDeleted.mockResolvedValue({
        id: 'kid-1',
        parentId: 'user-1',
      });
      repo.findVoiceById.mockResolvedValue({
        id: '11111111-1111-1111-1111-111111111111',
        userId: owner,
      });
      repo.update.mockResolvedValue({ id: 'kid-1', parentId: 'user-1' });

      await service.updateKid('kid-1', 'user-1', {
        preferredVoiceId: '11111111-1111-1111-1111-111111111111',
      });

      expect(repo.update).toHaveBeenCalledWith(
        'kid-1',
        expect.objectContaining({
          preferredVoiceId: '11111111-1111-1111-1111-111111111111',
        }),
      );
    });

    it('does not update the kid when the ElevenLabs id cannot be registered', async () => {
      repo.findByIdNotDeleted.mockResolvedValue({
        id: 'kid-1',
        parentId: 'user-1',
      });
      mockVoiceService.findOrCreateElevenLabsVoice.mockRejectedValue(
        new ConflictException('nope'),
      );

      await expect(
        service.updateKid('kid-1', 'user-1', {
          preferredVoiceId: 'clone-of-an-uploaded-voice',
        }),
      ).rejects.toThrow(ConflictException);
      expect(repo.update).not.toHaveBeenCalled();
    });
  });

  describe('deleteKid', () => {
    it('should soft-delete a kid', async () => {
      const kidId = 'kid-1';
      const userId = 'user-1';
      const existingKid = { id: kidId, parentId: userId };
      const softDeleted = { ...existingKid, isDeleted: true };

      repo.findByIdNotDeleted.mockResolvedValue(existingKid);
      repo.softDelete.mockResolvedValue(softDeleted);

      const result = await service.deleteKid(kidId, userId);
      expect(result).toEqual(softDeleted);
      expect(repo.softDelete).toHaveBeenCalledWith(kidId);
    });

    it('should hard-delete when permanent is true', async () => {
      const kidId = 'kid-1';
      const userId = 'user-1';
      const existingKid = { id: kidId, parentId: userId };

      repo.findByIdNotDeleted.mockResolvedValue(existingKid);
      repo.hardDelete.mockResolvedValue({ id: kidId });

      await service.deleteKid(kidId, userId, true);
      expect(repo.hardDelete).toHaveBeenCalledWith(kidId);
    });
  });

  describe('createKids', () => {
    it('should create multiple kids and return the user list', async () => {
      const userId = 'user-1';
      const dtos = [
        { name: 'Kid 1', ageRange: '5-8', avatarId: 'avatar-1' },
        { name: 'Kid 2', ageRange: '9-12', avatarId: 'avatar-2' },
      ];
      const dbKids = [
        { id: 'kid-1', ...dtos[0], parentId: userId, preferredVoiceId: null },
        { id: 'kid-2', ...dtos[1], parentId: userId, preferredVoiceId: null },
      ];

      repo.findUserByIdNotDeleted.mockResolvedValue({ id: userId });
      repo.createMany.mockResolvedValue(dbKids);
      repo.findAllByParentId.mockResolvedValue(dbKids);

      const result = await service.createKids(userId, dtos);

      expect(result).toEqual(dbKids);
      expect(repo.createMany).toHaveBeenCalledWith(
        userId,
        expect.arrayContaining([
          expect.objectContaining({ name: dtos[0].name, parentId: userId }),
          expect.objectContaining({ name: dtos[1].name, parentId: userId }),
        ]),
      );
    });

    it('returns the kids from the database when the kid list cannot be invalidated', async () => {
      const dbKids = [
        { id: 'kid-1', parentId: 'user-1', preferredVoiceId: null },
      ];
      repo.findUserByIdNotDeleted.mockResolvedValue({ id: 'user-1' });
      repo.createMany.mockResolvedValue(dbKids);
      repo.findAllByParentId.mockResolvedValue(dbKids);
      mockSharedStore.get.mockResolvedValue('generation-1');
      mockSharedStore.set.mockResolvedValue(false);
      mockCacheManager.get.mockResolvedValue([]);
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      try {
        await expect(
          service.createKids('user-1', [
            { name: 'Kid 1', ageRange: '5-8', avatarId: 'avatar-1' },
          ]),
        ).resolves.toEqual(dbKids);
        expect(warn).toHaveBeenCalledWith(
          'Kid list cache not invalidated: the shared cache refused the new generation',
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('should throw NotFoundException when parent is missing', async () => {
      repo.findUserByIdNotDeleted.mockResolvedValue(null);
      await expect(service.createKids('user-1', [])).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
