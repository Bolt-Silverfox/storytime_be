import {
  Controller,
  Post,
  Body,
  Req,
  UseInterceptors,
  UploadedFile,
  UseGuards,
  ParseFilePipe,
  MaxFileSizeValidator,
  FileTypeValidator,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiOperation,
  ApiResponse,
  ApiConsumes,
  ApiBody,
} from '@nestjs/swagger';
import {
  ALLOWED_IMAGE_TYPES,
  MAX_IMAGE_SIZE,
} from '@/shared/constants/upload.constants';
import { AvatarService } from './avatar.service';
import { uploadOwner } from '@/upload/upload.service';
import {
  AssignAvatarDto,
  AssignAvatarToUserDto,
  AssignAvatarToKidDto,
} from './dto/avatar.dto';
import {
  AuthSessionGuard,
  AuthenticatedRequest,
  requireSessionId,
} from '@/shared/guards/auth.guard';
import { AccessControlService } from '@/shared/access/access-control.service';
import { SuccessResponse } from '@/shared/dtos/api-response.dto';
import { RevokedSessionInterceptor } from '@/shared/interceptors/revoked-session.interceptor';

@Controller('avatars')
@UseGuards(AuthSessionGuard)
export class AvatarAssignmentController {
  constructor(
    private readonly avatarService: AvatarService,
    private readonly accessControl: AccessControlService,
  ) {}

  @Post('assign/user')
  @ApiOperation({
    summary: 'Assign avatar to user',
    description:
      'Assign an existing avatar to a user by providing userId and avatarId.',
  })
  @ApiBody({
    type: AssignAvatarDto,
    examples: {
      example1: {
        summary: 'Assign avatar to user',
        value: {
          userId: 'user-123',
          avatarId: 'avatar-456',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Avatar assigned to user successfully',
    schema: {
      example: {
        statusCode: 200,
        message: 'Avatar assigned to user successfully',
        data: {
          user: {
            id: 'user-123',
            email: 'test@gmail.com',
            name: 'John Doe',
            avatar: {
              id: 'avatar-456',
              name: 'Cool Avatar',
              url: 'https://avatar.com/new-avatar.png',
              isSystemAvatar: false,
              publicId: 'public_id_456',
              createdAt: '2023-10-01T12:00:00Z',
              updatedAt: '2023-10-02T10:30:00Z',
            },
            role: 'user',
            createdAt: '2023-10-01T12:00:00Z',
            updatedAt: '2023-10-02T10:30:00Z',
            title: 'Mr',
            profile: {
              id: 'profile-123',
              explicitContent: false,
              maxScreenTimeMins: 120,
              language: 'english',
              country: 'nigeria',
              createdAt: '2023-10-01T12:00:00Z',
              updatedAt: '2023-10-02T10:30:00Z',
            },
            numberOfKids: 2,
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Bad Request',
    schema: {
      example: {
        message: ['avatarId should not be empty'],
        statusCode: 400,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 403,
    description: 'Assigning to another user without being an admin',
    schema: {
      example: {
        message: 'You can only access your own data',
        statusCode: 403,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: {
      example: {
        message: 'Unauthorized',
        statusCode: 401,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Not Found',
    schema: {
      example: {
        message: 'User or avatar not found',
        statusCode: 404,
        details: {},
      },
    },
  })
  async assignAvatarToUser(
    @Body() assignAvatarDto: AssignAvatarToUserDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = this.accessControl.resolveUserId(
      req.authUserData,
      assignAvatarDto.userId,
    );
    const user = await this.avatarService.assignAvatarToUser(
      userId,
      assignAvatarDto.avatarId,
    );
    return new SuccessResponse(
      200,
      { user },
      'Avatar assigned to user successfully',
    );
  }

  @Post('assign/kid')
  @ApiOperation({
    summary: 'Assign avatar to kid',
    description:
      'Assign an existing avatar to a kid by providing kidId and avatarId.',
  })
  @ApiBody({
    type: AssignAvatarDto,
    examples: {
      example1: {
        summary: 'Assign avatar to kid',
        value: {
          kidId: 'kid-123',
          avatarId: 'avatar-456',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Avatar assigned to kid successfully',
    schema: {
      example: {
        statusCode: 200,
        message: 'Avatar assigned to kid successfully',
        data: {
          kid: {
            id: 'kid-123',
            name: 'Little John',
            ageRange: '3-5',
            avatar: {
              id: 'avatar-456',
              name: 'Kids Avatar',
              url: 'https://avatar.com/kid-avatar.png',
              isSystemAvatar: true,
              publicId: 'public_id_456',
              createdAt: '2023-10-01T12:00:00Z',
              updatedAt: '2023-10-02T10:30:00Z',
            },
            parentId: 'user-123',
            createdAt: '2023-10-01T12:00:00Z',
            updatedAt: '2023-10-02T10:30:00Z',
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Bad Request',
    schema: {
      example: {
        message: 'kidId is required',
        statusCode: 400,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: {
      example: {
        message: 'Unauthorized',
        statusCode: 401,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Not Found',
    schema: {
      example: {
        message: 'Kid or avatar not found',
        statusCode: 404,
        details: {},
      },
    },
  })
  async assignAvatarToKid(
    @Body() assignAvatarDto: AssignAvatarToKidDto,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.accessControl.assertKidAccess(
      req.authUserData,
      assignAvatarDto.kidId,
    );
    const kid = await this.avatarService.assignAvatarToKid(
      assignAvatarDto.kidId,
      assignAvatarDto.avatarId,
    );
    return new SuccessResponse(
      200,
      { kid },
      'Avatar assigned to kid successfully',
    );
  }

  @Post('upload/user')
  @UseInterceptors(RevokedSessionInterceptor, FileInterceptor('image'))
  @ApiOperation({
    summary: 'Upload and assign user avatar',
    description:
      'Upload a custom avatar image and assign it to a user. Max file size: 5MB. Supported formats: PNG, JPEG, JPG, GIF, WebP.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        image: {
          type: 'string',
          format: 'binary',
          description: 'Avatar image file (required)',
        },
        userId: {
          type: 'string',
          description:
            'User ID to assign the avatar to (optional; defaults to the authenticated user, other users are admin only)',
          example: 'user-123',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'User avatar uploaded successfully',
    schema: {
      example: {
        statusCode: 200,
        message: 'User avatar uploaded successfully',
        data: {
          user: {
            id: 'user-123',
            email: 'test@gmail.com',
            name: 'John Doe',
            avatar: {
              id: 'avatar-new-123',
              name: 'Custom Uploaded Avatar',
              url: 'https://cloudinary.com/uploaded-avatar.png',
              isSystemAvatar: false,
              publicId: 'uploaded_public_id_123',
              createdAt: '2023-10-02T10:30:00Z',
              updatedAt: '2023-10-02T10:30:00Z',
            },
            role: 'user',
            createdAt: '2023-10-01T12:00:00Z',
            updatedAt: '2023-10-02T10:30:00Z',
            title: 'Mr',
            profile: {
              id: 'profile-123',
              explicitContent: false,
              maxScreenTimeMins: 120,
              language: 'english',
              country: 'nigeria',
              createdAt: '2023-10-01T12:00:00Z',
              updatedAt: '2023-10-02T10:30:00Z',
            },
            numberOfKids: 2,
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Bad Request',
    schema: {
      example: {
        message: 'Invalid file or upload failed',
        statusCode: 400,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: {
      example: {
        message: 'Unauthorized',
        statusCode: 401,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Not Found',
    schema: {
      example: {
        message: 'User not found',
        statusCode: 404,
        details: {},
      },
    },
  })
  async uploadUserAvatar(
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: MAX_IMAGE_SIZE }),
          new FileTypeValidator({ fileType: ALLOWED_IMAGE_TYPES }),
        ],
      }),
    )
    file: Express.Multer.File,
    @Body('userId') requestedUserId: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = this.accessControl.resolveUserId(
      req.authUserData,
      requestedUserId,
    );
    const user = await this.avatarService.uploadAndAssignUserAvatar(
      userId,
      file,
      uploadOwner(req.authUserData),
      requireSessionId(req.authUserData),
    );
    return new SuccessResponse(200, user, 'User avatar uploaded successfully');
  }

  @Post('upload/kid')
  @UseInterceptors(RevokedSessionInterceptor, FileInterceptor('image'))
  @ApiOperation({
    summary: 'Upload and assign kid avatar',
    description:
      'Upload a custom avatar image and assign it to a kid. Max file size: 5MB. Supported formats: PNG, JPEG, JPG, GIF, WebP.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['kidId'],
      properties: {
        image: {
          type: 'string',
          format: 'binary',
          description: 'Avatar image file (required)',
        },
        kidId: {
          type: 'string',
          description: 'Kid ID to assign the avatar to (required)',
          example: 'kid-456',
        },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Kid avatar uploaded successfully',
    schema: {
      example: {
        statusCode: 200,
        message: 'Kid avatar uploaded successfully',
        data: {
          kid: {
            id: 'kid-456',
            name: 'Sarah Johnson',
            ageRange: '6-8',
            avatar: {
              id: 'avatar-kid-new-456',
              name: 'Kids Custom Avatar',
              url: 'https://cloudinary.com/kid-uploaded-avatar.png',
              isSystemAvatar: false,
              publicId: 'kid_uploaded_public_id_456',
              createdAt: '2023-10-02T10:30:00Z',
              updatedAt: '2023-10-02T10:30:00Z',
            },
            parentId: 'user-123',
            createdAt: '2023-10-01T12:00:00Z',
            updatedAt: '2023-10-02T10:30:00Z',
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Bad Request',
    schema: {
      example: {
        message: 'Invalid file or upload failed',
        statusCode: 400,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: {
      example: {
        message: 'Unauthorized',
        statusCode: 401,
        details: {},
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Not Found',
    schema: {
      example: {
        message: 'Kid not found',
        statusCode: 404,
        details: {},
      },
    },
  })
  async uploadKidAvatar(
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: MAX_IMAGE_SIZE }),
          new FileTypeValidator({ fileType: ALLOWED_IMAGE_TYPES }),
        ],
      }),
    )
    file: Express.Multer.File,
    @Body('kidId') kidId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.accessControl.assertKidAccess(req.authUserData, kidId);
    const kid = await this.avatarService.uploadAndAssignKidAvatar(
      kidId,
      file,
      uploadOwner(req.authUserData),
      requireSessionId(req.authUserData),
    );
    return new SuccessResponse(
      200,
      { kid },
      'Kid avatar uploaded successfully',
    );
  }
}
