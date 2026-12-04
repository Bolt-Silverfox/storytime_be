import { Controller, Delete, Param, Req, UseGuards } from '@nestjs/common';
import { UploadService } from './upload.service';
import {
  AuthSessionGuard,
  AuthenticatedRequest,
} from '@/shared/guards/auth.guard';

@Controller('upload')
@UseGuards(AuthSessionGuard)
export class UploadController {
  constructor(private readonly uploadService: UploadService) {}

  @Delete(':publicId')
  async remove(
    @Param('publicId') publicId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.uploadService.deleteOwned(publicId, req.authUserData);
    return { success: true };
  }
}
