import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class RegisterV2EnabledGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(): boolean {
    if (this.configService.get<boolean>('REGISTER_V2_ENABLED') !== true) {
      throw new NotFoundException();
    }
    return true;
  }
}
