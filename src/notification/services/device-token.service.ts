import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { DeviceToken, DevicePlatform, Prisma } from '@prisma/client';
import {
  DEVICE_TOKEN_REPOSITORY,
  IDeviceTokenRepository,
} from '../repositories';

export interface RegisterDeviceDto {
  token: string;
  platform: DevicePlatform;
  deviceName?: string;
}

export interface DeviceTokenResponse {
  id: string;
  platform: DevicePlatform;
  isActive: boolean;
  createdAt: Date;
  lastUsed: Date;
}

@Injectable()
export class DeviceTokenService {
  private readonly logger = new Logger(DeviceTokenService.name);

  constructor(
    @Inject(DEVICE_TOKEN_REPOSITORY)
    private readonly deviceTokenRepository: IDeviceTokenRepository,
  ) {}

  /**
   * Register a device token for push notifications
   * If the token already exists for another user, it will be reassigned
   */
  async registerDeviceToken(
    userId: string,
    sessionId: string,
    dto: RegisterDeviceDto,
  ): Promise<DeviceTokenResponse> {
    return this.deviceTokenRepository.executeTransaction(async (tx) => {
      await this.deviceTokenRepository.lockUserForLiveSession(
        userId,
        sessionId,
        tx,
      );
      return this.registerDeviceTokenLocked(userId, dto, tx);
    });
  }

  private async registerDeviceTokenLocked(
    userId: string,
    dto: RegisterDeviceDto,
    tx: Prisma.TransactionClient,
  ): Promise<DeviceTokenResponse> {
    const { token, platform, deviceName } = dto;

    // Check if token already exists
    const existingToken = await this.deviceTokenRepository.findUniqueByToken(
      token,
      tx,
    );

    if (existingToken) {
      // If same user, just reactivate and update
      if (existingToken.userId === userId) {
        const updated = await this.deviceTokenRepository.updateByToken(
          token,
          {
            isActive: true,
            platform,
            lastUsed: new Date(),
            ...(deviceName !== undefined && { deviceName }),
          },
          tx,
        );

        this.logger.log(
          `Reactivated device token for user ${userId} (${platform})`,
        );
        return this.toResponse(updated);
      }

      // Token belongs to another user - reassign it
      // (This happens when user logs out and another user logs in on same device)
      const reassigned = await this.deviceTokenRepository.updateByToken(
        token,
        {
          userId,
          platform,
          isActive: true,
          lastUsed: new Date(),
          ...(deviceName !== undefined && { deviceName }),
        },
        tx,
      );

      this.logger.log(
        `Reassigned device token to user ${userId} (${platform})`,
      );
      return this.toResponse(reassigned);
    }

    // Create new token (with deduplication for same device)
    // Deactivate old tokens for same device
    if (deviceName) {
      await this.deviceTokenRepository.updateManyTokens(
        {
          userId,
          platform,
          deviceName,
          isDeleted: false,
          token: { not: token },
        },
        { isActive: false, isDeleted: true, deletedAt: new Date() },
        tx,
      );
    }
    const created = await this.deviceTokenRepository.createToken(
      { userId, token, platform, isActive: true, deviceName },
      tx,
    );

    this.logger.log(
      `Registered new device token for user ${userId} (${platform})`,
    );
    return this.toResponse(created);
  }

  /**
   * Unregister a device token
   * Only the owner can unregister their token
   */
  async unregisterDeviceToken(
    userId: string,
    token: string,
  ): Promise<{ success: boolean }> {
    const deviceToken =
      await this.deviceTokenRepository.findUniqueByToken(token);

    if (!deviceToken) {
      throw new NotFoundException('Device token not found');
    }

    if (deviceToken.userId !== userId) {
      throw new ForbiddenException("Cannot unregister another user's device");
    }

    // Soft delete by marking as inactive
    await this.deviceTokenRepository.updateByToken(token, { isActive: false });

    this.logger.log(`Unregistered device token for user ${userId}`);
    return { success: true };
  }

  /**
   * Get all active device tokens for a user
   */
  async getUserDeviceTokens(userId: string): Promise<DeviceTokenResponse[]> {
    const tokens = await this.deviceTokenRepository.findActiveByUser(userId);

    return tokens.map((t) => this.toResponse(t));
  }

  /**
   * Unregister all device tokens for a user (e.g., on logout from all devices)
   */
  async unregisterAllUserTokens(userId: string): Promise<{ count: number }> {
    const result = await this.deviceTokenRepository.updateManyTokens(
      {
        userId,
        isActive: true,
      },
      { isActive: false },
    );

    this.logger.log(
      `Unregistered ${result.count} device tokens for user ${userId}`,
    );
    return { count: result.count };
  }

  /**
   * Check if user has any active mobile device tokens
   * (Used to determine if push notifications are available)
   */
  async hasActiveMobileTokens(userId: string): Promise<boolean> {
    const count =
      await this.deviceTokenRepository.countActiveMobileTokens(userId);

    return count > 0;
  }

  /**
   * Check if user has web token registered (for SSE preference)
   */
  async hasActiveWebToken(userId: string): Promise<boolean> {
    const count = await this.deviceTokenRepository.countActiveWebTokens(userId);

    return count > 0;
  }

  /**
   * Clean up stale tokens (not used in last 90 days)
   * Should be run as a scheduled job
   */
  async cleanupStaleTokens(): Promise<{ count: number }> {
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    const result =
      await this.deviceTokenRepository.deleteStaleTokens(ninetyDaysAgo);

    this.logger.log(`Cleaned up ${result.count} stale device tokens`);
    return { count: result.count };
  }

  private toResponse(token: DeviceToken): DeviceTokenResponse {
    return {
      id: token.id,
      platform: token.platform,
      isActive: token.isActive,
      createdAt: token.createdAt,
      lastUsed: token.lastUsed,
    };
  }
}
