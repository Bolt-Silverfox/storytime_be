import {
  Injectable,
  Inject,
  NotFoundException,
  BadRequestException,
  PayloadTooLargeException,
  Logger,
} from '@nestjs/common';
import { UploadService, UploadOwner } from '../upload/upload.service';
import { CreateAvatarDto, UpdateAvatarDto } from './dto/avatar.dto';
import {
  IAvatarRepository,
  AVATAR_REPOSITORY,
  ReplacementData,
} from './repositories';
import { SessionRevokedError } from '@/prisma/live-session';

@Injectable()
export class AvatarService {
  private readonly logger = new Logger(AvatarService.name);

  constructor(
    @Inject(AVATAR_REPOSITORY)
    private readonly avatarRepository: IAvatarRepository,
    private readonly uploadService: UploadService,
  ) {}

  // Helper Methods

  private withoutCredentials<
    T extends { passwordHash: string | null; pinHash: string | null },
  >(user: T): Omit<T, 'passwordHash' | 'pinHash'> {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { passwordHash, pinHash, ...safe } = user;
    return safe;
  }

  private async uploadAndReplace<T>(
    entityId: string,
    entityType: 'user' | 'kid',
    file: Express.Multer.File,
    owner: UploadOwner | undefined,
    replaceAndAssign: (name: string, data: ReplacementData) => Promise<T>,
  ): Promise<T> {
    let uploadResult;
    try {
      uploadResult = await this.uploadService.uploadImage(
        file,
        'avatars',
        owner,
      );
    } catch (error) {
      if (
        error instanceof PayloadTooLargeException ||
        error instanceof SessionRevokedError
      )
        throw error;
      this.logger.error(
        `Failed to upload ${entityType} avatar to Cloudinary:`,
        error,
      );
      throw new BadRequestException('Failed to upload avatar image');
    }

    try {
      return await replaceAndAssign(`${entityType}-avatar-${entityId}`, {
        url: uploadResult.secure_url,
        publicId: uploadResult.public_id,
        isSystemAvatar: false,
      });
    } catch (error) {
      await this.uploadService
        .deleteImage(uploadResult.public_id)
        .catch((cleanupError: Error) =>
          this.logger.warn(
            `Failed to release avatar upload "${uploadResult.public_id}": ${cleanupError.message}`,
          ),
        );
      throw error;
    }
  }

  private async destroyDisplaced(publicId: string | null) {
    if (!publicId) return;
    try {
      await this.uploadService.deleteImage(publicId);
    } catch (error) {
      this.logger.warn('Failed to delete displaced avatar upload:', error);
    }
  }

  private async releaseReplacedAvatar(
    previous: {
      id: string;
      publicId: string | null;
      isSystemAvatar: boolean;
    } | null,
    replaced: { avatar: { id: string }; displacedPublicId: string | null },
  ) {
    await this.destroyDisplaced(replaced.displacedPublicId);
    try {
      if (
        previous &&
        !previous.isSystemAvatar &&
        previous.publicId &&
        previous.id !== replaced.avatar.id
      ) {
        const publicId = await this.avatarRepository.retireAvatarIfUnreferenced(
          previous.id,
        );
        if (publicId) await this.uploadService.deleteImage(publicId);
      }
    } catch (error) {
      this.logger.warn('Failed to delete old avatar:', error);
    }
  }

  async getAllSystemAvatars() {
    return this.avatarRepository.findAllSystemAvatars();
  }

  async getSystemAvatars() {
    return this.avatarRepository.findSystemAvatars();
  }

  async getAllAvatars(includeDeleted: boolean = false) {
    return this.avatarRepository.findAll(includeDeleted);
  }

  async createAvatar(
    createAvatarDto: CreateAvatarDto,
    file: Express.Multer.File,
    isSystemAvatar: boolean = false,
    createdByUserId?: string,
    owner?: UploadOwner,
  ) {
    let uploadResult: { secure_url: string; public_id: string } | undefined;

    if (file) {
      try {
        uploadResult = await this.uploadService.uploadImage(
          file,
          'avatars',
          owner,
        );
      } catch (error) {
        if (
          error instanceof PayloadTooLargeException ||
          error instanceof SessionRevokedError
        )
          throw error;
        this.logger.error('Failed to upload image to Cloudinary:', error);
        throw new BadRequestException('Failed to upload image');
      }
    } else if (!createAvatarDto.url && isSystemAvatar) {
      // For system avatars, either file or URL is required
      throw new BadRequestException(
        'Either image file or URL is required for system avatars',
      );
    } else if (!isSystemAvatar) {
      // For custom avatars, file is required (file is already falsy in this branch)
      throw new BadRequestException(
        'Image file is required for custom avatars',
      );
    }

    // Generate avatar name
    const avatarName =
      createAvatarDto.name ||
      (isSystemAvatar
        ? 'System Avatar'
        : `Custom Avatar - ${new Date().toISOString()}`);

    // URL is guaranteed by validation above (file upload or provided URL)
    const avatarUrl = uploadResult?.secure_url || createAvatarDto.url;
    if (!avatarUrl) {
      throw new BadRequestException('Avatar URL is required');
    }
    if (!uploadResult) {
      await this.uploadService.assertNotOwedDeletion(avatarUrl);
    }

    try {
      return await this.avatarRepository.create({
        name: avatarName,
        url: avatarUrl,
        publicId: uploadResult?.public_id || null,
        isSystemAvatar: isSystemAvatar,
        createdBy: createdByUserId,
      });
    } catch (error) {
      if (uploadResult) {
        await this.uploadService
          .deleteImage(uploadResult.public_id)
          .catch((cleanupError: Error) =>
            this.logger.warn(
              `Failed to release avatar upload "${uploadResult.public_id}": ${cleanupError.message}`,
            ),
          );
      }
      throw error;
    }
  }

  async updateAvatar(
    id: string,
    updateAvatarDto: UpdateAvatarDto,
    file?: Express.Multer.File,
  ) {
    const avatar = await this.avatarRepository.findByIdNotDeleted(id);
    if (!avatar) {
      throw new NotFoundException('Avatar not found');
    }

    let uploadResult: { secure_url: string; public_id: string } | undefined;
    const data: { name?: string; url?: string; publicId?: string } = {
      ...updateAvatarDto,
    };

    if (!file && updateAvatarDto.url) {
      await this.uploadService.assertNotOwedDeletion(updateAvatarDto.url);
    }

    if (file) {
      if (avatar.publicId) {
        try {
          await this.uploadService.deleteImage(avatar.publicId);
        } catch (error) {
          this.logger.warn(
            'Failed to delete old image from Cloudinary:',
            error,
          );
        }
      }

      try {
        uploadResult = await this.uploadService.uploadImage(file, 'avatars');
        data.url = uploadResult.secure_url;
        data.publicId = uploadResult.public_id;
      } catch (error) {
        this.logger.error('Failed to upload new image to Cloudinary:', error);
        throw new BadRequestException('Failed to upload new image');
      }
    }

    return this.avatarRepository.update(id, data);
  }

  async updateSystemAvatar(
    id: string,
    updateAvatarDto: UpdateAvatarDto,
    file?: Express.Multer.File,
  ) {
    const avatar = await this.avatarRepository.findByIdNotDeleted(id);
    if (!avatar) {
      throw new NotFoundException('System avatar not found');
    }

    if (!avatar.isSystemAvatar) {
      throw new BadRequestException('Cannot update non-system avatar');
    }

    return this.updateAvatar(id, updateAvatarDto, file);
  }

  async softDeleteAvatar(id: string) {
    const avatar = await this.avatarRepository.findByIdNotDeleted(id);
    if (!avatar) {
      throw new NotFoundException('Avatar not found');
    }

    // For system avatars, check if they're in use
    if (avatar.isSystemAvatar) {
      const usersUsing = await this.avatarRepository.countUsersUsingAvatar(id);
      const kidsUsing = await this.avatarRepository.countKidsUsingAvatar(id);

      if (usersUsing > 0 || kidsUsing > 0) {
        throw new BadRequestException(
          'Cannot delete avatar that is currently in use',
        );
      }
    }

    return this.avatarRepository.softDelete(id);
  }

  async permanentDeleteAvatar(id: string) {
    const avatar = await this.avatarRepository.findById(id);
    if (!avatar) {
      throw new NotFoundException('Avatar not found');
    }

    // For system avatars, check if they're in use
    if (avatar.isSystemAvatar) {
      const usersUsing = await this.avatarRepository.countUsersUsingAvatar(id);
      const kidsUsing = await this.avatarRepository.countKidsUsingAvatar(id);

      if (usersUsing > 0 || kidsUsing > 0) {
        throw new BadRequestException(
          'Cannot delete avatar that is currently in use',
        );
      }
    }

    if (avatar.publicId) {
      try {
        await this.uploadService.deleteImage(avatar.publicId);
      } catch (error) {
        this.logger.warn('Failed to delete image from Cloudinary:', error);
      }
    }

    return this.avatarRepository.hardDelete(id);
  }

  async restoreAvatar(id: string) {
    const avatar = await this.avatarRepository.findById(id);

    if (!avatar) {
      throw new NotFoundException('Avatar not found');
    }

    if (!avatar.isDeleted) {
      return avatar; // Already not deleted
    }

    return this.avatarRepository.restore(id);
  }

  private isAssignableTo(
    avatar: { isSystemAvatar: boolean; name: string | null },
    entityType: 'user' | 'kid',
    entityId: string,
  ) {
    return (
      avatar.isSystemAvatar ||
      avatar.name === `${entityType}-avatar-${entityId}`
    );
  }

  async assignAvatarToUser(userId: string, avatarId: string) {
    const user = await this.avatarRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const avatar = await this.avatarRepository.findByIdNotDeleted(avatarId);
    if (!avatar || !this.isAssignableTo(avatar, 'user', userId)) {
      throw new NotFoundException('Avatar not found');
    }

    return this.withoutCredentials(
      await this.avatarRepository.updateUserAvatar(userId, avatarId),
    );
  }

  async assignAvatarToKid(kidId: string, avatarId: string) {
    const kid = await this.avatarRepository.findKidById(kidId);
    if (!kid) {
      throw new NotFoundException('Kid not found');
    }

    const avatar = await this.avatarRepository.findByIdNotDeleted(avatarId);
    if (!avatar || !this.isAssignableTo(avatar, 'kid', kidId)) {
      throw new NotFoundException('Avatar not found');
    }

    return this.avatarRepository.updateKidAvatar(kidId, avatarId);
  }

  async uploadAndAssignUserAvatar(
    userId: string,
    file: Express.Multer.File,
    owner: UploadOwner,
    sessionId: string,
  ) {
    const user = await this.avatarRepository.findUserWithAvatar(userId);

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const replaced = await this.uploadAndReplace(
      userId,
      'user',
      file,
      owner,
      (name, data) =>
        this.avatarRepository.replaceAndAssignUserAvatar(userId, name, data, {
          userId: owner.userId,
          sessionId,
        }),
    );
    await this.releaseReplacedAvatar(replaced.previous, replaced);
    return this.withoutCredentials(replaced.user);
  }

  async uploadAndAssignKidAvatar(
    kidId: string,
    file: Express.Multer.File,
    owner: UploadOwner,
    sessionId: string,
  ) {
    const kid = await this.avatarRepository.findKidWithAvatar(kidId);

    if (!kid) {
      throw new NotFoundException('Kid not found');
    }

    const replaced = await this.uploadAndReplace(
      kidId,
      'kid',
      file,
      owner,
      (name, data) =>
        this.avatarRepository.replaceAndAssignKidAvatar(kidId, name, data, {
          userId: owner.userId,
          sessionId,
        }),
    );
    await this.releaseReplacedAvatar(replaced.previous, replaced);
    return replaced.kid;
  }
}
