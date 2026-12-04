import { INestApplication, NotFoundException } from '@nestjs/common';
import request from 'supertest';
import { UploadController } from './upload.controller';
import { UploadService } from './upload.service';
import { ALICE, bearer, createAuthzApp } from '@/shared/testing/authz-harness';

describe('UploadController authorization', () => {
  let app: INestApplication;
  const uploads = {
    deleteOwned: jest.fn().mockResolvedValue(undefined),
    uploadFile: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    app = await createAuthzApp(
      [UploadController],
      [{ provide: UploadService, useValue: uploads }],
    );
  });

  afterEach(() => app.close());

  it('does not expose POST /upload, even to an authenticated user', async () => {
    await request(app.getHttpServer() as Parameters<typeof request>[0])
      .post('/upload')
      .set('Authorization', bearer('alice'))
      .attach('file', Buffer.from('<html></html>'), {
        filename: 'x.html',
        contentType: 'text/html',
      })
      .expect(404);
    expect(uploads.uploadFile).not.toHaveBeenCalled();
  });

  describe('DELETE /upload/:publicId', () => {
    const del = (id = 'storytime%2Fabc') =>
      request(app.getHttpServer() as Parameters<typeof request>[0]).delete(
        `/upload/${id}`,
      );

    it('rejects anonymous callers with 401', async () => {
      await del().expect(401);
      expect(uploads.deleteOwned).not.toHaveBeenCalled();
    });

    it('passes the decoded public id and the caller to the service', async () => {
      await del().set('Authorization', bearer('alice')).expect(200);
      expect(uploads.deleteOwned).toHaveBeenCalledWith(
        'storytime/abc',
        expect.objectContaining({ userId: ALICE }),
      );
    });

    it("answers 404 when the service says the upload is not the caller's", async () => {
      uploads.deleteOwned.mockRejectedValueOnce(new NotFoundException());
      await del().set('Authorization', bearer('alice')).expect(404);
    });
  });
});
