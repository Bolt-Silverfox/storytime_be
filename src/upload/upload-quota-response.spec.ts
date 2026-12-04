import {
  Controller,
  INestApplication,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { UploadService } from './upload.service';
import { PrismaService } from '../prisma/prisma.service';
import { HttpExceptionFilter } from '@/shared/filters/http-exception.filter';
import { MAX_USER_UPLOAD_BYTES } from '@/shared/constants/upload.constants';

@Controller('quota-probe')
class QuotaProbeController {
  constructor(private readonly uploads: UploadService) {}

  @Post()
  @UseInterceptors(FileInterceptor('file'))
  upload(@UploadedFile() file: Express.Multer.File) {
    return this.uploads.uploadFile(file, { userId: 'u1', exempt: false });
  }
}

describe('upload quota response body', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      userUpload: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { bytes: MAX_USER_UPLOAD_BYTES } }),
      },
    };
    const prisma = {
      $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [QuotaProbeController],
      providers: [UploadService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });

  afterAll(() => app.close());

  it('keeps the machine-readable code and the message through the exception filter', async () => {
    const res = await request(
      app.getHttpServer() as Parameters<typeof request>[0],
    )
      .post('/quota-probe')
      .attach('file', Buffer.from('data'), 'a.txt')
      .expect(413);
    expect(res.body).toMatchObject({
      statusCode: 413,
      error: 'UPLOAD_QUOTA_EXCEEDED',
      code: 'UPLOAD_QUOTA_EXCEEDED',
      message:
        'Upload storage limit reached. Delete some uploads and try again.',
    });
  });
});
