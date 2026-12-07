import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { AuthThrottleGuard } from '@/shared/guards/auth-throttle.guard';
import { THROTTLE_LIMITS } from '@/shared/config/throttle.config';
import { API_V2_ROUTE_BASE } from '@/shared/config/api-prefix';
import {
  RequestResetDto,
  ResetPasswordV2Dto,
  ValidateResetTokenV2Dto,
} from './dto/auth.dto';
import { PasswordService } from './services/password.service';

const resetThrottle = {
  short: {
    limit: THROTTLE_LIMITS.AUTH_PASSWORD_RESET.limit,
    ttl: THROTTLE_LIMITS.AUTH_PASSWORD_RESET.ttl,
  },
};

const clientIp = (req: Request) =>
  req.ip || req.headers['x-forwarded-for']?.toString().split(',')[0].trim();

@ApiTags('Auth v2')
@Controller(`${API_V2_ROUTE_BASE}/auth`)
@SkipThrottle()
export class PasswordResetV2Controller {
  constructor(private readonly passwordService: PasswordService) {}

  @Post('request-password-reset')
  @UseGuards(AuthThrottleGuard)
  @Throttle(resetThrottle)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Request an 8-digit password reset code',
    description:
      'Always answers 200, whether or not the email has an account. At most 5 codes are emailed per email per hour; a new code replaces the previous one.',
  })
  @ApiBody({ type: RequestResetDto })
  @ApiResponse({ status: 200, description: 'Password reset token sent' })
  async requestPasswordReset(
    @Body() body: RequestResetDto,
    @Req() req: Request,
  ) {
    return this.passwordService.requestPasswordReset(
      body,
      clientIp(req),
      req.headers['user-agent'],
      'v2',
    );
  }

  @Post('validate-reset-token')
  @UseGuards(AuthThrottleGuard)
  @Throttle(resetThrottle)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Check an 8-digit password reset code',
    description:
      'The code is bound to the email it was sent to and stops working after 5 wrong guesses. Codes from /api/v1 are not accepted.',
  })
  @ApiBody({ type: ValidateResetTokenV2Dto })
  @ApiResponse({ status: 200, description: 'Valid reset token' })
  @ApiResponse({ status: 404, description: 'Invalid reset token' })
  @ApiResponse({ status: 401, description: 'Reset token has expired' })
  async validateResetToken(@Body() body: ValidateResetTokenV2Dto) {
    return this.passwordService.validateResetToken(
      body.token,
      body.email,
      body,
      'v2',
    );
  }

  @Post('reset-password')
  @UseGuards(AuthThrottleGuard)
  @Throttle(resetThrottle)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Set a new password with an 8-digit reset code',
    description:
      'Consumes the code and signs out every session of the account. Codes from /api/v1 are not accepted.',
  })
  @ApiBody({ type: ResetPasswordV2Dto })
  @ApiResponse({
    status: 200,
    description: 'Password has been reset successfully',
  })
  @ApiResponse({ status: 404, description: 'Invalid reset token' })
  @ApiResponse({ status: 401, description: 'Reset token has expired' })
  async resetPassword(@Body() body: ResetPasswordV2Dto, @Req() req: Request) {
    return this.passwordService.resetPassword(
      body.token,
      body.email,
      body.newPassword,
      body,
      clientIp(req),
      req.headers['user-agent'],
      'v2',
    );
  }
}
