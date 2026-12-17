import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AvatarAssignmentController } from '@/avatar/avatar-assignment.controller';
import { AvatarCoreController } from '@/avatar/avatar-core.controller';
import { AvatarService } from '@/avatar/avatar.service';
import { UserController } from '@/user/user.controller';
import { UserService } from '@/user/user.service';
import { UserDataExportService } from '@/user/services/user-data-export.service';
import { UploadService } from '@/upload/upload.service';
import { VoiceController } from '@/voice/voice.controller';
import { VoiceService } from '@/voice/voice.service';
import { StoryService } from '@/story/story.service';
import { TextToSpeechService } from '@/story/text-to-speech.service';
import { SpeechToTextService } from '@/voice/speech-to-text.service';
import { VoiceQuotaService } from '@/voice/voice-quota.service';
import { TtsBatchQueueService } from '@/voice/queue/tts-batch-queue.service';
import { StoryQuotaService } from '@/story/story-quota.service';
import { GuestSessionService } from '@/guest/guest-session.service';
import { GuestStoryAudioService } from '@/voice/guest-story-audio.service';
import {
  BOB,
  BOB_KID,
  bearer,
  createAuthzApp,
  dbControl,
} from '@/shared/testing/authz-harness';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const png = { filename: 'a.png', contentType: 'image/png' };

describe('upload routes when the session is revoked mid-request', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeEach(async () => {
    const stub = {};
    app = await createAuthzApp(
      [
        AvatarAssignmentController,
        AvatarCoreController,
        UserController,
        VoiceController,
      ],
      [
        { provide: AvatarService, useValue: stub },
        { provide: UserService, useValue: stub },
        { provide: UserDataExportService, useValue: stub },
        { provide: UploadService, useValue: stub },
        { provide: VoiceService, useValue: stub },
        { provide: StoryService, useValue: stub },
        { provide: TextToSpeechService, useValue: stub },
        { provide: SpeechToTextService, useValue: stub },
        { provide: VoiceQuotaService, useValue: stub },
        { provide: TtsBatchQueueService, useValue: stub },
        { provide: StoryQuotaService, useValue: stub },
        { provide: GuestSessionService, useValue: stub },
        { provide: GuestStoryAudioService, useValue: stub },
      ],
    );
  });

  afterEach(() => app.close());

  const failingRequests: [string, number, () => request.Test][] = [
    [
      "kid avatar upload for another parent's kid",
      403,
      () =>
        http()
          .post('/avatars/upload/kid')
          .set('Authorization', bearer('alice'))
          .field('kidId', BOB_KID)
          .attach('image', PNG, png),
    ],
    [
      "user avatar upload for another user's account",
      403,
      () =>
        http()
          .post('/avatars/upload/user')
          .set('Authorization', bearer('alice'))
          .field('userId', BOB)
          .attach('image', PNG, png),
    ],
    [
      'system avatar upload with a file that is not an image',
      400,
      () =>
        http()
          .post('/avatars')
          .set('Authorization', bearer('admin'))
          .field('name', 'Fox')
          .attach('image', Buffer.from('not an image'), {
            filename: 'a.txt',
            contentType: 'text/plain',
          }),
    ],
    [
      'own avatar upload without a file',
      400,
      () =>
        http()
          .post('/user/me/upload-avatar')
          .set('Authorization', bearer('alice')),
    ],
    [
      'voice upload of a file that is not audio',
      415,
      () =>
        http()
          .post('/voice/upload')
          .set('Authorization', bearer('alice'))
          .field('name', 'Dad')
          .attach('file', PNG, png),
    ],
  ];

  it.each(failingRequests)(
    '%s answers 401 once the session is revoked',
    async (_label, _status, send) => {
      dbControl.session = 'revoked';

      const res = await send();

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Session has been revoked');
    },
  );

  it.each(failingRequests)(
    '%s keeps its own error while the session is live',
    async (_label, status, send) => {
      expect((await send()).status).toBe(status);
    },
  );

  it.each(failingRequests)(
    '%s keeps its own error when the session lookup fails',
    async (_label, status, send) => {
      dbControl.session = 'lookup-fails';

      expect((await send()).status).toBe(status);
    },
  );
});
