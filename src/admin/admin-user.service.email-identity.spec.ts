import { ConflictException } from '@nestjs/common';
import { AdminUserService } from './admin-user.service';
import type { IAdminUserRepository } from './repositories/admin-user.repository.interface';
import type { IAdminPaymentRepository } from './repositories/admin-payment.repository.interface';
import type { AdminFxRateService } from './admin-fx-rate.service';
import { EmailAlreadyRegisteredError } from '../prisma/email-identity';

describe('AdminUserService email identity', () => {
  const serviceWith = (userRepo: Partial<IAdminUserRepository>) =>
    new AdminUserService(
      userRepo as IAdminUserRepository,
      {} as IAdminPaymentRepository,
      {} as AdminFxRateService,
    );

  it('refuses an admin whose email a concurrent sign-up claimed in another casing', async () => {
    const service = serviceWith({
      findByEmail: jest.fn().mockResolvedValue(null),
      createAdmin: jest
        .fn()
        .mockRejectedValue(new EmailAlreadyRegisteredError()),
    });

    const error: unknown = await service
      .createAdmin({
        email: 'new.admin@example.com',
        password: 'Password1#',
        name: 'Admin',
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).message).toBe(
      'User with this email already exists',
    );
  });

  it('refuses an email change that another account holds in another casing, even when an older account matches first', async () => {
    const user = { id: 'user-a', email: 'Mixed@Example.com' };
    const updateUserFields = jest
      .fn()
      .mockRejectedValue(new EmailAlreadyRegisteredError());
    const service = serviceWith({
      findById: jest.fn().mockResolvedValue(user),
      findByEmail: jest.fn().mockResolvedValue(user),
      updateUserFields,
    });

    const error: unknown = await service
      .updateUser('user-a', { email: 'mixed@example.com' })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).message).toBe('Email already in use');
    expect(updateUserFields).toHaveBeenCalledWith('user-a', {
      email: 'mixed@example.com',
    });
  });

  it('lets an admin change only the casing of a user email', async () => {
    const user = { id: 'user-1', email: 'Mixed@Example.com' };
    const updateUserFields = jest.fn().mockResolvedValue(user);
    const service = serviceWith({
      findById: jest.fn().mockResolvedValue(user),
      findByEmail: jest.fn().mockResolvedValue(user),
      updateUserFields,
    });

    await service.updateUser('user-1', { email: 'mixed@example.com' });

    expect(updateUserFields).toHaveBeenCalledWith('user-1', {
      email: 'mixed@example.com',
    });
  });
});
