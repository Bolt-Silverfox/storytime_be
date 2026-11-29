import { ConflictException } from '@nestjs/common';
import { AdminUserService } from './admin-user.service';
import type { IAdminUserRepository } from './repositories/admin-user.repository.interface';
import type { IAdminPaymentRepository } from './repositories/admin-payment.repository.interface';
import type { AdminFxRateService } from './admin-fx-rate.service';

describe('AdminUserService admin creation', () => {
  it('refuses an admin whose email a concurrent sign-up claimed in another casing', async () => {
    const userRepo = {
      findByEmail: jest.fn().mockResolvedValue(null),
      createAdmin: jest.fn().mockResolvedValue(null),
    };
    const service = new AdminUserService(
      userRepo as unknown as IAdminUserRepository,
      {} as IAdminPaymentRepository,
      {} as AdminFxRateService,
    );

    await expect(
      service.createAdmin({
        email: 'new.admin@example.com',
        password: 'Password1#',
        name: 'Admin',
      }),
    ).rejects.toEqual(
      new ConflictException('User with this email already exists'),
    );
  });

  it('lets an admin change only the casing of a user email', async () => {
    const user = { id: 'user-1', email: 'Mixed@Example.com' };
    const userRepo = {
      findById: jest.fn().mockResolvedValue(user),
      findByEmail: jest.fn().mockResolvedValue(user),
      updateUserFields: jest.fn().mockResolvedValue(user),
    };
    const service = new AdminUserService(
      userRepo as unknown as IAdminUserRepository,
      {} as IAdminPaymentRepository,
      {} as AdminFxRateService,
    );

    await service.updateUser('user-1', { email: 'mixed@example.com' });

    expect(userRepo.updateUserFields).toHaveBeenCalledWith('user-1', {
      email: 'mixed@example.com',
    });
  });
});
