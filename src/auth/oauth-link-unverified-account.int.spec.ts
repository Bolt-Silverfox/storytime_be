import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import {
  INestApplication,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { createCache } from 'cache-manager';
import { v2 as cloudinary } from 'cloudinary';
import appleSigninAuth from 'apple-signin-auth';
import { OAuth2Client } from 'google-auth-library';
import { get as httpGet, Server } from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleAuthGuard } from './guards/google-auth.guard';
import { AUTH_REPOSITORY, PrismaAuthRepository } from './repositories';
import { AccountLinkingService } from './services/account-linking.service';
import { EmailVerificationService } from './services/email-verification.service';
import { OAuthService } from './services/oauth.service';
import { OnboardingService } from './services/onboarding.service';
import { PasswordService } from './services/password.service';
import { TokenService } from './services/token.service';
import { PrismaService } from '@/prisma/prisma.service';
import {
  lockUserForLiveSession,
  SessionRevokedError,
} from '@/prisma/live-session';
import { RedisService } from '@/redis/redis.service';
import { FakeRedisClient } from '@/shared/testing/fake-redis';
import { applyApiPrefix } from '@/shared/config/api-prefix';
import { CACHE_KEYS } from '@/shared/constants/cache-keys.constants';
import { HttpExceptionFilter } from '@/shared/filters/http-exception.filter';
import { AuthThrottleGuard } from '@/shared/guards/auth-throttle.guard';
import { SuccessResponseInterceptor } from '@/shared/interceptors/success-response.interceptor';
import { DeviceController } from '@/notification/device.controller';
import { NotificationService } from '@/notification/notification.service';
import {
  DEVICE_TOKEN_REPOSITORY,
  PrismaDeviceTokenRepository,
} from '@/notification/repositories';
import { DeviceTokenService } from '@/notification/services/device-token.service';
import { AccessControlService } from '@/shared/access/access-control.service';
import { UploadService } from '@/upload/upload.service';
import { USER_REPOSITORY, PrismaUserRepository } from '@/user/repositories';
import { UserDataExportService } from '@/user/services/user-data-export.service';
import { UserPinService } from '@/user/services/user-pin.service';
import { UserController } from '@/user/user.controller';
import { UserService } from '@/user/user.service';
import { AvatarAssignmentController } from '@/avatar/avatar-assignment.controller';
import { AvatarService } from '@/avatar/avatar.service';
import {
  AVATAR_REPOSITORY,
  PrismaAvatarRepository,
} from '@/avatar/repositories';
import { SseController } from '@/notification/sse.controller';
import { JobEventsService } from '@/notification/services/job-events.service';
import { HttpService } from '@nestjs/axios';
import { SubscriptionService } from '@/subscription/subscription.service';
import { CircuitBreakerService } from '@/shared/services/circuit-breaker.service';
import { ElevenLabsTTSProvider } from '@/voice/providers/eleven-labs-tts.provider';
import { PrismaVoiceRepository } from '@/voice/repositories/prisma-voice.repository';
import { VoiceLibraryService } from '@/voice/services/voice-library.service';
import { VoiceResponseMapper } from '@/voice/services/voice-response.mapper';
import { PrismaVoiceUserRepository } from '@/voice/repositories/prisma-user.repository';
import { PrismaUserUsageRepository } from '@/voice/repositories/prisma-user-usage.repository';
import { PrismaKidRepository } from '@/kid/repositories/prisma-kid.repository';
import { JobEventType } from '@/notification/services/job-events.service';
import { KidService } from '@/kid/kid.service';
import { VoiceService } from '@/voice/voice.service';
import { VoiceRetirementListener } from '@/voice/listeners/voice-retirement.listener';

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn(),
}));

jest.mock('apple-signin-auth', () => ({
  __esModule: true,
  default: { verifyIdToken: jest.fn() },
}));

const dbUrl = process.env.OAUTH_LINK_SCRATCH_DATABASE_URL;
const d = dbUrl ? describe : describe.skip;

const run = randomBytes(6).toString('hex');
const domain = `ol${run}.test`;
const attackerPassword = 'Att4cker#pw';

type Session = { jwt: string; refreshToken: string };

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const voiceFile = {
  buffer: Buffer.from('audio'),
  size: 5,
} as Express.Multer.File;

const sessionOf = (jwt: string): string =>
  (
    JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as {
      authSessionId: string;
    }
  ).authSessionId;

type JobStream = {
  status?: number;
  received: () => string;
  ended: Promise<void>;
  close: () => void;
};

d('OAuth sign-in to an account someone else registered (scratch DB)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let seq = 0;
  const verifyGoogle = jest.fn();
  const sendVerification = jest.fn();
  const verifyApple = appleSigninAuth.verifyIdToken as jest.Mock;
  const jobEvents = new JobEventsService();
  const uploads = {
    uploadImage: jest.fn(),
    uploadFile: jest.fn(),
    deleteImage: jest.fn(),
    releaseRecorded: jest.fn(),
  };
  const elevenLabs = { addVoice: jest.fn(), deleteVoice: jest.fn() };
  let voiceLibrary: VoiceLibraryService;
  const cache = createCache();

  const http = () => request(app.getHttpServer() as Server);
  const nextEmail = () => `victim${(seq += 1)}@${domain}`;

  const register = async (email: string): Promise<Session> => {
    const res = await http()
      .post('/api/v1/auth/register')
      .send({ email, password: attackerPassword, fullName: 'Eve Attacker' });
    expect(res.status).toBe(200);
    return res.body.data;
  };

  const passwordLogin = (email: string) =>
    http()
      .post('/api/v1/auth/login')
      .send({ email, password: attackerPassword });

  const refresh = (token: string) =>
    http().post('/api/v1/auth/refresh').send({ token });

  const authed = (jwt: string) =>
    http()
      .get('/api/v1/auth/linked-accounts')
      .set('Authorization', `Bearer ${jwt}`);

  const googleSignIn = (
    email: string,
    sub: string,
    emailVerified: boolean = true,
  ) => {
    verifyGoogle.mockResolvedValueOnce({
      getPayload: () => ({ sub, email, email_verified: emailVerified }),
    });
    return http().post('/api/v1/auth/google').send({ id_token: 'google' });
  };

  const appleSignIn = (email: string, sub: string) => {
    verifyApple.mockResolvedValueOnce({ sub, email, email_verified: 'true' });
    return http().post('/api/v1/auth/apple').send({ id_token: 'apple' });
  };

  const account = (email: string) =>
    prisma.user.findUniqueOrThrow({ where: { email } });

  const bearer = (jwt: string) => ({ Authorization: `Bearer ${jwt}` });

  const openJobStream = async (
    jwt: string,
    path = '/api/v1/events/jobs',
  ): Promise<JobStream> => {
    const server = app.getHttpServer() as Server;
    if (!server.listening) {
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
    }
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const req = httpGet(
        {
          host: '127.0.0.1',
          port,
          path,
          headers: bearer(jwt),
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          resolve({
            status: res.statusCode,
            received: () => body,
            ended: new Promise((done) => res.on('close', () => done())),
            close: () => req.destroy(),
          });
        },
      );
      req.on('error', reject);
    });
  };

  const within = <T>(ms: number, promise: Promise<T>) =>
    Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);

  const eventually = async (check: () => boolean) => {
    const deadline = performance.now() + 2_000;
    while (!check() && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return check();
  };

  const waitUntilBlockedBy = async (holderPid: number) => {
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      const [{ waiting }] = await prisma.$queryRaw<{ waiting: bigint }[]>`
        SELECT count(*) AS waiting FROM pg_stat_activity
        WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
      if (waiting > 0n) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('the request never waited on the held user row');
  };

  const racingTakeover = async <T>(
    userId: string,
    send: () => Promise<T>,
    retiredVoiceIds: string[] = [],
  ) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: (pid: number) => void;
    const rowLocked = new Promise<number>((resolve) => (locked = resolve));
    const takeover = prisma.$transaction(
      async (tx) => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM users
          WHERE id = ${userId} FOR UPDATE`;
        locked(pid);
        await gate;
        await tx.user.update({
          where: { id: userId },
          data: { isEmailVerified: true },
        });
        await tx.session.deleteMany({ where: { userId } });
        if (retiredVoiceIds.length > 0) {
          await tx.kid.updateMany({
            where: {
              parentId: userId,
              preferredVoiceId: { in: retiredVoiceIds },
            },
            data: { preferredVoiceId: null },
          });
          await tx.userUsage.updateMany({
            where: { userId, selectedSecondVoiceId: { in: retiredVoiceIds } },
            data: { selectedSecondVoiceId: null },
          });
          await tx.voice.updateMany({
            where: { id: { in: retiredVoiceIds } },
            data: { isDeleted: true, deletedAt: new Date() },
          });
        }
      },
      { timeout: 15_000 },
    );
    const holderPid = await Promise.race([
      rowLocked,
      takeover.then(() => {
        throw new Error('the takeover finished without locking the user row');
      }),
    ]);
    const outcome = send().then(
      (value) => value,
      (error: unknown) => error,
    );
    try {
      await waitUntilBlockedBy(holderPid);
    } finally {
      release();
      await takeover;
    }
    return outcome;
  };

  beforeAll(async () => {
    (OAuth2Client as unknown as jest.Mock).mockImplementation(() => ({
      verifyIdToken: verifyGoogle,
    }));
    prisma = new PrismaClient({ datasources: { db: { url: dbUrl! } } });
    await prisma.$connect();
    const config: Record<string, string> = {
      GOOGLE_CLIENT_ID: 'google-client',
      APPLE_CLIENT_ID: 'apple-client',
      JWT_SECRET: `int-secret-${run}`,
    };

    voiceLibrary = new VoiceLibraryService(
      new PrismaVoiceRepository(prisma as unknown as PrismaService),
      { get: () => undefined } as unknown as ConfigService,
      {} as HttpService,
      elevenLabs as unknown as ElevenLabsTTSProvider,
      new VoiceResponseMapper(),
      {} as CircuitBreakerService,
      {
        isPremiumUser: () => Promise.resolve(true),
      } as unknown as SubscriptionService,
      uploads as unknown as UploadService,
    );

    const moduleRef = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      controllers: [
        AuthController,
        DeviceController,
        UserController,
        SseController,
        AvatarAssignmentController,
      ],
      providers: [
        AuthService,
        OAuthService,
        OnboardingService,
        PasswordService,
        TokenService,
        AccountLinkingService,
        {
          provide: JwtService,
          useValue: new JwtService({ secret: `int-secret-${run}` }),
        },
        {
          provide: AUTH_REPOSITORY,
          useValue: new PrismaAuthRepository(
            prisma as unknown as PrismaService,
          ),
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RedisService, useValue: { client: {} } },
        DeviceTokenService,
        {
          provide: DEVICE_TOKEN_REPOSITORY,
          useValue: new PrismaDeviceTokenRepository(
            prisma as unknown as PrismaService,
          ),
        },
        { provide: NotificationService, useValue: {} },
        UserService,
        {
          provide: USER_REPOSITORY,
          useValue: new PrismaUserRepository(
            prisma as unknown as PrismaService,
          ),
        },
        { provide: UserPinService, useValue: {} },
        { provide: UploadService, useValue: uploads },
        { provide: UserDataExportService, useValue: {} },
        AccessControlService,
        { provide: JobEventsService, useValue: jobEvents },
        AvatarService,
        {
          provide: AVATAR_REPOSITORY,
          useValue: new PrismaAvatarRepository(
            prisma as unknown as PrismaService,
          ),
        },
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: VoiceLibraryService, useValue: voiceLibrary },
        VoiceRetirementListener,
        {
          provide: ConfigService,
          useValue: { get: (k: string) => config[k] },
        },
        {
          provide: EmailVerificationService,
          useValue: { sendEmailVerification: sendVerification },
        },
      ],
    })
      .overrideGuard(AuthThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(GoogleAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    applyApiPrefix(app);
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalInterceptors(new SuccessResponseInterceptor());
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });

  beforeEach(() => {
    uploads.uploadImage.mockImplementation(() =>
      Promise.resolve({
        secure_url: `https://cdn.test/${run}/${seq}.png`,
        public_id: `avatars/${run}-${seq}`,
      }),
    );
    uploads.uploadFile.mockImplementation(() =>
      Promise.resolve({
        secure_url: `https://cdn.test/${run}/${seq}.mp3`,
        public_id: `voices/${run}-${seq}`,
        resource_type: 'video',
      }),
    );
    uploads.deleteImage.mockReset().mockResolvedValue(undefined);
    uploads.releaseRecorded
      .mockReset()
      .mockImplementation((publicId: string, userId: string) =>
        new UploadService(prisma as unknown as PrismaService).releaseRecorded(
          publicId,
          userId,
        ),
      );
    elevenLabs.addVoice
      .mockReset()
      .mockImplementation(() => Promise.resolve(`el-${run}-${seq}`));
    elevenLabs.deleteVoice.mockReset().mockResolvedValue(undefined);
  });

  afterAll(async () => {
    try {
      await app?.close();
      await prisma?.user.deleteMany({
        where: { email: { endsWith: domain } },
      });
      await prisma?.avatar.deleteMany({
        where: { publicId: { startsWith: `avatars/${run}-` } },
      });
    } finally {
      await prisma?.$disconnect();
    }
  });

  it.each([
    ['Google', (email: string) => googleSignIn(email, `g-${email}`)],
    ['Apple', (email: string) => appleSignIn(email, `a-${email}`)],
  ])(
    'locks the pre-registering attacker out when the owner signs in with %s',
    async (_provider, ownerSignIn) => {
      const email = nextEmail();
      const attacker = await register(email);
      expect((await authed(attacker.jwt)).status).toBe(200);
      expect((await refresh(attacker.refreshToken)).status).toBe(201);

      await prisma.user.update({
        where: { email },
        data: { hasLocalPassword: true },
      });

      const owner = await ownerSignIn(email);
      expect(owner.status).toBe(200);
      expect(owner.body.data.user.email).toBe(email);
      const ownerSession: Session = owner.body.data;

      expect((await passwordLogin(email)).status).toBe(400);
      expect((await refresh(attacker.refreshToken)).status).toBe(401);
      expect((await authed(attacker.jwt)).status).toBe(401);

      expect((await authed(ownerSession.jwt)).status).toBe(200);
      expect((await refresh(ownerSession.refreshToken)).status).toBe(201);
      const stored = await account(email);
      expect(stored.isEmailVerified).toBe(true);
      expect(stored.hasLocalPassword).toBe(false);
    },
  );

  it('drops the PIN and push device tokens the attacker set before the owner linked', async () => {
    const email = nextEmail();
    await register(email);
    const { id } = await account(email);
    await prisma.user.update({
      where: { id },
      data: { pinHash: 'attacker' },
    });
    await prisma.deviceToken.create({
      data: { userId: id, token: `fcm-${run}-${seq}`, platform: 'android' },
    });

    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

    expect((await account(email)).pinHash).toBeNull();
    expect(await prisma.deviceToken.count({ where: { userId: id } })).toBe(0);
  });

  it('unlinks a Google the registrant attached before when the owner links Apple', async () => {
    const email = nextEmail();
    await register(email);
    const eve = { email: `eve${seq}@${domain}`, sub: `g-eve-${run}-${seq}` };
    await prisma.user.update({
      where: { email },
      data: { googleId: eve.sub },
    });

    expect((await appleSignIn(email, `a-${email}`)).status).toBe(200);

    const stored = await account(email);
    expect(stored.appleId).toBe(`a-${email}`);
    expect(stored.googleId).toBeNull();
    const eveSignIn = await googleSignIn(eve.email, eve.sub);
    expect(eveSignIn.status).toBe(200);
    expect(eveSignIn.body.data.user.email).toBe(eve.email);
  });

  it('refuses to link a provider to an account whose email is not verified', async () => {
    const email = nextEmail();
    const attacker = await register(email);
    verifyGoogle.mockResolvedValueOnce({
      getPayload: () => ({ sub: `g-eve-${run}-${seq}`, email: 'eve@x.test' }),
    });

    const res = await http()
      .post('/api/v1/auth/link/google')
      .set(bearer(attacker.jwt))
      .send({ id_token: 'google' });

    expect(res.status).toBe(403);
    expect((await account(email)).googleId).toBeNull();
  });

  it('lets a verified account link a provider under its live session', async () => {
    const email = nextEmail();
    const first = await register(email);
    await prisma.user.update({
      where: { email },
      data: { isEmailVerified: true },
    });
    verifyGoogle.mockResolvedValueOnce({
      getPayload: () => ({ sub: `g-own-${run}-${seq}`, email }),
    });

    const res = await http()
      .post('/api/v1/auth/link/google')
      .set(bearer(first.jwt))
      .send({ id_token: 'google' });

    expect(res.status).toBe(200);
    expect((await account(email)).googleId).toBe(`g-own-${run}-${seq}`);
  });

  describe('a registrant request that waits out the owner takeover', () => {
    const registrant = async () => {
      const email = nextEmail();
      const session = await register(email);
      const { id } = await account(email);
      return { email, id, session };
    };

    it('cannot link its provider after the takeover revoked its session', async () => {
      const { email, id, session } = await registrant();
      verifyGoogle.mockResolvedValueOnce({
        getPayload: () => ({ sub: `g-late-${run}-${seq}`, email: 'x@y.z' }),
      });

      const res = await racingTakeover(id, () =>
        http()
          .post('/api/v1/auth/link/google')
          .set(bearer(session.jwt))
          .send({ id_token: 'google' }),
      );

      expect(res).toMatchObject({ status: 401 });
      expect((await account(email)).googleId).toBeNull();
    });

    it('cannot change the password after the takeover revoked its session', async () => {
      const { email, id, session } = await registrant();
      const before = (await account(email)).passwordHash;

      const res = await racingTakeover(id, () =>
        http()
          .post('/api/v1/auth/change-password')
          .set(bearer(session.jwt))
          .send({ oldPassword: attackerPassword, newPassword: 'N3w#Attacker' }),
      );

      expect(res).toMatchObject({ status: 401 });
      expect((await account(email)).passwordHash).toBe(before);
    });

    it('cannot register a push device after the takeover revoked its session', async () => {
      const { id, session } = await registrant();

      const res = await racingTakeover(id, () =>
        http()
          .post('/api/v1/devices/register')
          .set(bearer(session.jwt))
          .send({ token: `fcm-late-${run}-${seq}`, platform: 'android' }),
      );

      expect(res).toMatchObject({ status: 401 });
      expect(await prisma.deviceToken.count({ where: { userId: id } })).toBe(0);
    });

    it('cannot set a PIN after the takeover revoked its session', async () => {
      const { email, id, session } = await registrant();
      await prisma.user.update({
        where: { id },
        data: { onboardingStatus: 'profile_setup' },
      });

      const res = await racingTakeover(id, () =>
        http()
          .post('/api/v1/user/me/pin')
          .set(bearer(session.jwt))
          .send({ pin: '123456' }),
      );

      expect(res).toMatchObject({ status: 401 });
      expect((await account(email)).pinHash).toBeNull();
    });

    it('cannot set its avatar through the user upload after the takeover revoked its session', async () => {
      const { email, id, session } = await registrant();

      const res = await racingTakeover(id, () =>
        http()
          .post('/api/v1/user/me/upload-avatar')
          .set(bearer(session.jwt))
          .attach('file', png, { filename: 'a.png', contentType: 'image/png' }),
      );

      expect(res).toMatchObject({ status: 401 });
      expect((await account(email)).avatarId).toBeNull();
      expect(uploads.deleteImage).toHaveBeenCalledWith(`avatars/${run}-${seq}`);
    });

    it('cannot set its avatar through the avatar upload after the takeover revoked its session', async () => {
      const { email, id, session } = await registrant();

      const res = await racingTakeover(id, () =>
        http()
          .post('/api/v1/avatars/upload/user')
          .set(bearer(session.jwt))
          .attach('image', png, {
            filename: 'a.png',
            contentType: 'image/png',
          }),
      );

      expect(res).toMatchObject({ status: 401 });
      expect((await account(email)).avatarId).toBeNull();
      expect(uploads.deleteImage).toHaveBeenCalledWith(`avatars/${run}-${seq}`);
    });

    it('cannot set a kid avatar after the takeover revoked its session', async () => {
      const { id, session } = await registrant();
      const kid = await prisma.kid.create({
        data: { parentId: id, name: 'Kid' },
      });

      const res = await racingTakeover(id, () =>
        http()
          .post('/api/v1/avatars/upload/kid')
          .set(bearer(session.jwt))
          .field('kidId', kid.id)
          .attach('image', png, {
            filename: 'a.png',
            contentType: 'image/png',
          }),
      );

      expect(res).toMatchObject({ status: 401 });
      expect(
        (await prisma.kid.findUniqueOrThrow({ where: { id: kid.id } }))
          .avatarId,
      ).toBeNull();
    });

    it('cannot reserve a voice upload after the takeover revoked its session', async () => {
      const { id, session } = await registrant();
      uploads.uploadFile.mockClear();

      const outcome = await racingTakeover(id, () =>
        voiceLibrary.uploadVoiceFile(
          { userId: id },
          sessionOf(session.jwt),
          voiceFile,
          { name: 'Eve' },
        ),
      );

      expect(outcome).toBeInstanceOf(UnauthorizedException);
      expect(await prisma.voice.count({ where: { userId: id } })).toBe(0);
      expect(uploads.uploadFile).not.toHaveBeenCalled();
      expect(elevenLabs.addVoice).not.toHaveBeenCalled();
    });
  });

  it('refuses to set a PIN for a user soft-deleted under a live session', async () => {
    const email = nextEmail();
    const session = await register(email);
    const { id } = await account(email);
    await prisma.user.update({ where: { id }, data: { isDeleted: true } });
    const users = new PrismaUserRepository(prisma as unknown as PrismaService);

    await expect(
      users.setPinUnderLiveSession(id, sessionOf(session.jwt), 'hash'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id } })).pinHash,
    ).toBeNull();
  });

  describe('a voice selection racing the takeover that retires the voice', () => {
    const asPrisma = () => prisma as unknown as PrismaService;
    const registrantVoice = async () => {
      const email = nextEmail();
      await register(email);
      const { id } = await account(email);
      const voice = await prisma.voice.create({
        data: { userId: id, name: 'eve', type: 'uploaded', url: 'u' },
      });
      return { id, voiceId: voice.id };
    };

    it('lets the takeover retire the voice instead of deadlocking on the user preference', async () => {
      const { id, voiceId } = await registrantVoice();

      const outcome = await racingTakeover(
        id,
        () =>
          new PrismaVoiceUserRepository(
            asPrisma(),
          ).updatePreferredVoiceWithInclude(id, voiceId),
        [voiceId],
      );

      expect(outcome).toBeNull();
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id } }))
          .preferredVoiceId,
      ).toBeNull();
    });

    it('lets the takeover retire the voice instead of deadlocking on a kid preference', async () => {
      const { id, voiceId } = await registrantVoice();
      const kid = await prisma.kid.create({
        data: { parentId: id, name: 'Kid' },
      });

      const outcome = await racingTakeover(
        id,
        () =>
          new PrismaKidRepository(asPrisma()).update(kid.id, {
            preferredVoiceId: voiceId,
          }),
        [voiceId],
      );

      expect(outcome).toBeInstanceOf(NotFoundException);
      expect(
        (await prisma.kid.findUniqueOrThrow({ where: { id: kid.id } }))
          .preferredVoiceId,
      ).toBeNull();
    });

    it('lets the takeover retire the voice instead of deadlocking on the second voice', async () => {
      const { id, voiceId } = await registrantVoice();
      await prisma.userUsage.create({
        data: { userId: id, currentMonth: '2026-12' },
      });

      const outcome = await racingTakeover(
        id,
        () =>
          new PrismaUserUsageRepository(asPrisma()).lockSecondVoiceIfNull(
            id,
            voiceId,
          ),
        [voiceId],
      );

      expect(outcome).toEqual({ count: 0 });
      expect(
        (await prisma.userUsage.findUniqueOrThrow({ where: { userId: id } }))
          .selectedSecondVoiceId,
      ).toBeNull();
    });
  });

  it('releases the clone, the file and the reservation when the owner takes over mid voice upload', async () => {
    const email = nextEmail();
    const session = await register(email);
    const { id } = await account(email);
    const cloneId = `el-${run}-${seq}`;
    elevenLabs.addVoice.mockImplementation(async () => {
      await googleSignIn(email, `g-${email}`);
      return cloneId;
    });

    await expect(
      voiceLibrary.uploadVoiceFile(
        { userId: id },
        sessionOf(session.jwt),
        voiceFile,
        { name: 'Eve' },
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect((await account(email)).googleId).toBe(`g-${email}`);
    expect(elevenLabs.deleteVoice).toHaveBeenCalledWith(cloneId);
    expect(uploads.deleteImage).toHaveBeenCalledWith(
      `voices/${run}-${seq}`,
      'video',
    );
    expect(await prisma.voice.count({ where: { userId: id } })).toBe(0);
  });

  it('answers 401 when the owner takes over mid voice upload and cloning then fails', async () => {
    const email = nextEmail();
    const session = await register(email);
    const { id } = await account(email);
    elevenLabs.addVoice.mockImplementation(async () => {
      await googleSignIn(email, `g-${email}`);
      throw new Error('clone rejected');
    });

    await expect(
      voiceLibrary.uploadVoiceFile(
        { userId: id },
        sessionOf(session.jwt),
        voiceFile,
        { name: 'Eve' },
      ),
    ).rejects.toBeInstanceOf(SessionRevokedError);

    expect(uploads.deleteImage).toHaveBeenCalledWith(
      `voices/${run}-${seq}`,
      'video',
    );
    expect(await prisma.voice.count({ where: { userId: id } })).toBe(0);
  });

  it('keeps the cloning error when cloning fails under a live session', async () => {
    const email = nextEmail();
    const session = await register(email);
    const { id } = await account(email);
    elevenLabs.addVoice.mockRejectedValue(new Error('clone rejected'));

    await expect(
      voiceLibrary.uploadVoiceFile(
        { userId: id },
        sessionOf(session.jwt),
        voiceFile,
        { name: 'Eve' },
      ),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('still uploads a voice under a live session', async () => {
    const email = nextEmail();
    const session = await register(email);
    const { id } = await account(email);

    const { voice } = await voiceLibrary.uploadVoiceFile(
      { userId: id },
      sessionOf(session.jwt),
      voiceFile,
      { name: 'Mine' },
    );

    expect(
      await prisma.voice.findUniqueOrThrow({ where: { id: voice.id } }),
    ).toMatchObject({
      url: `https://cdn.test/${run}/${seq}.mp3`,
      elevenLabsVoiceId: `el-${run}-${seq}`,
      isDeleted: false,
    });
  });

  it.each([
    ['/api/v1/user/me/upload-avatar', 'file'],
    ['/api/v1/avatars/upload/user', 'image'],
  ])(
    'still sets an avatar through %s under a live session',
    async (path, field) => {
      const email = nextEmail();
      const session = await register(email);

      const res = await http()
        .post(path)
        .set(bearer(session.jwt))
        .attach(field, png, { filename: 'a.png', contentType: 'image/png' });

      expect([200, 201]).toContain(res.status);
      expect((await account(email)).avatarId).not.toBeNull();
    },
  );

  it.each([
    ['expired', { expiresAt: new Date(Date.now() - 1_000) }],
    ['soft-deleted', { deletedAt: new Date() }],
  ])(
    'treats an %s session as revoked under the user lock',
    async (_state, data) => {
      const email = nextEmail();
      const session = await register(email);
      const { id } = await account(email);
      const sessionId = sessionOf(session.jwt);
      await prisma.session.update({ where: { id: sessionId }, data });

      await expect(
        prisma.$transaction((tx) => lockUserForLiveSession(tx, id, sessionId)),
      ).rejects.toBeInstanceOf(SessionRevokedError);
    },
  );

  it.each([
    ['all job events', () => '/api/v1/events/jobs'],
    ['one job', (job: string) => `/api/v1/events/jobs/${job}`],
  ])(
    'sends the registrant %s stream an error event and ends it once the owner takes over',
    async (_stream, pathFor) => {
      const email = nextEmail();
      const registrant = await register(email);
      const { id } = await account(email);
      const job = `job-${run}-${seq}`;
      const after = `after-${run}-${seq}`;
      const stream = await openJobStream(registrant.jwt, pathFor(job));
      try {
        expect(stream.status).toBe(200);
        jobEvents.emitProgress(job, id, 'story', 10, 'before');
        expect(
          await eventually(() => stream.received().includes('before')),
        ).toBe(true);

        expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);
        jobEvents.emitProgress(job, id, 'story', 50, after);

        expect(await within(2_000, stream.ended)).toBe(true);
        expect(stream.received()).not.toContain(after);
        expect(stream.received()).toMatch(
          /event: error\nid: \d+\ndata: Session has been revoked\n\n$/,
        );
      } finally {
        stream.close();
      }
    },
  );

  it.each([JobEventType.COMPLETED, JobEventType.FAILED])(
    'ends a live single-job stream after delivering its %s event',
    async (type) => {
      const email = nextEmail();
      const session = await register(email);
      const { id } = await account(email);
      const job = `job-${run}-${seq}`;
      const stream = await openJobStream(
        session.jwt,
        `/api/v1/events/jobs/${job}`,
      );
      try {
        jobEvents.emit({
          type,
          jobId: job,
          userId: id,
          jobType: 'story',
          timestamp: new Date(),
        });

        expect(await within(2_000, stream.ended)).toBe(true);
        expect(stream.received()).toContain(`\\"type\\":\\"${type}\\"`);
        expect(stream.received()).not.toContain('event: error');
      } finally {
        stream.close();
      }
    },
  );

  it.each([
    [
      'changes the password',
      (jwt: string) =>
        http()
          .post('/api/v1/auth/change-password')
          .set(bearer(jwt))
          .send({ oldPassword: attackerPassword, newPassword: 'N3w#Owner1' }),
    ],
    [
      'registers a push device',
      (jwt: string) =>
        http()
          .post('/api/v1/devices/register')
          .set(bearer(jwt))
          .send({ token: `fcm-live-${run}-${seq}`, platform: 'android' }),
    ],
  ] as const)('still %s under a live session', async (action, send) => {
    const email = nextEmail();
    const session = await register(email);

    const res = await send(session.jwt);

    expect([200, 201]).toContain(res.status);
    if (action === 'changes the password') {
      const { passwordHash } = await account(email);
      expect(await bcrypt.compare('N3w#Owner1', passwordHash)).toBe(true);
    } else {
      const { id } = await account(email);
      expect(
        await prisma.deviceToken.count({
          where: { userId: id, token: `fcm-live-${run}-${seq}` },
        }),
      ).toBe(1);
    }
  });

  it('still sets a PIN under a live session at the PIN step', async () => {
    const email = nextEmail();
    const session = await register(email);
    await prisma.user.update({
      where: { email },
      data: { onboardingStatus: 'profile_setup' },
    });

    const res = await http()
      .post('/api/v1/user/me/pin')
      .set(bearer(session.jwt))
      .send({ pin: '123456' });

    expect([200, 201]).toContain(res.status);
    expect((await account(email)).pinHash).not.toBeNull();
  });

  it('refuses a verified-email link to an unverified account that carries no replacement password', async () => {
    const email = nextEmail();
    const attacker = await register(email);
    const { id, passwordHash } = await account(email);
    const repository = new PrismaAuthRepository(
      prisma as unknown as PrismaService,
    );

    await expect(
      repository.linkGoogleAccountIfUnset(id, `g-${email}`, {
        verifiedEmail: email,
      }),
    ).resolves.toEqual({ count: 0 });

    expect(await account(email)).toMatchObject({
      googleId: null,
      isEmailVerified: false,
      passwordHash,
    });
    expect((await refresh(attacker.refreshToken)).status).toBe(201);
  });

  const registrantWithUploadedVoice = async () => {
    const email = nextEmail();
    await register(email);
    const { id } = await account(email);
    const publicId = `voices/${run}-retired-${seq}`;
    const cloneId = `el-${run}-retired-${seq}`;
    await prisma.voice.create({
      data: {
        userId: id,
        name: 'eve',
        type: 'uploaded',
        url: `https://cdn.test/${publicId}.mp3`,
        publicId,
        elevenLabsVoiceId: cloneId,
      },
    });
    await prisma.userUpload.create({
      data: { userId: id, publicId, resourceType: 'video', bytes: 10 },
    });
    return { email, publicId, cloneId };
  };

  const CLEANUP_WAIT_LIMIT_MS = 5000;
  const untilCleanupDone = async (check: () => Promise<boolean>) => {
    const deadline = Date.now() + CLEANUP_WAIT_LIMIT_MS;
    while (!(await check())) {
      if (Date.now() > deadline) {
        throw new Error(
          `the retired voice cleanup did not finish within ${CLEANUP_WAIT_LIMIT_MS}ms`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const ledgerRows = (publicId: string) =>
    prisma.userUpload.count({ where: { publicId } });

  it("deletes the registrant's voice sample and clone after the takeover commits", async () => {
    const { email, publicId, cloneId } = await registrantWithUploadedVoice();
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });
    try {
      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

      await untilCleanupDone(async () => (await ledgerRows(publicId)) === 0);
      await untilCleanupDone(() =>
        Promise.resolve(elevenLabs.deleteVoice.mock.calls.length > 0),
      );
      expect(destroy).toHaveBeenCalledWith(publicId, {
        resource_type: 'video',
      });
      expect(elevenLabs.deleteVoice).toHaveBeenCalledWith(cloneId);
    } finally {
      destroy.mockRestore();
    }
  });

  it('signs in and still deletes the retired voice sample when the kid list cache cannot be cleared', async () => {
    const { email, publicId } = await registrantWithUploadedVoice();
    const { id } = await account(email);
    await prisma.kid.create({
      data: {
        parentId: id,
        name: 'Kid',
        preferredVoiceId: (
          await prisma.voice.findFirstOrThrow({ where: { publicId } })
        ).id,
      },
    });
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });
    const generationWrite = jest
      .spyOn(cache.stores[cache.stores.length - 1], 'set')
      .mockRejectedValue(new Error('cache unavailable'));
    try {
      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);
      expect(generationWrite).toHaveBeenCalledWith(
        CACHE_KEYS.USER_KIDS_GENERATION(id),
        expect.any(String),
        expect.any(Number),
      );

      await untilCleanupDone(async () => (await ledgerRows(publicId)) === 0);
    } finally {
      generationWrite.mockRestore();
      destroy.mockRestore();
    }
  });

  it('signs in when clearing the kid list cache never finishes', async () => {
    const { email, publicId } = await registrantWithUploadedVoice();
    const { id } = await account(email);
    await prisma.kid.create({
      data: {
        parentId: id,
        name: 'Kid',
        preferredVoiceId: (
          await prisma.voice.findFirstOrThrow({ where: { publicId } })
        ).id,
      },
    });
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });
    const generationWrite = jest
      .spyOn(cache.stores[cache.stores.length - 1], 'set')
      .mockReturnValue(new Promise(() => undefined));
    try {
      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);
      expect(generationWrite).toHaveBeenCalledWith(
        CACHE_KEYS.USER_KIDS_GENERATION(id),
        expect.any(String),
        expect.any(Number),
      );

      await untilCleanupDone(async () => (await ledgerRows(publicId)) === 0);
    } finally {
      generationWrite.mockRestore();
      destroy.mockRestore();
    }
  });

  it('deletes the sample of a voice the registrant deleted before the takeover when its earlier release failed', async () => {
    const { email, publicId } = await registrantWithUploadedVoice();
    await prisma.voice.updateMany({
      where: { publicId },
      data: { isDeleted: true, deletedAt: new Date() },
    });
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' });
    try {
      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

      await untilCleanupDone(async () => (await ledgerRows(publicId)) === 0);
    } finally {
      destroy.mockRestore();
    }
  });

  it("keeps the sample's ledger row when its delete fails after the takeover", async () => {
    const { email, publicId } = await registrantWithUploadedVoice();
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'error' });
    try {
      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

      await untilCleanupDone(() =>
        Promise.resolve(destroy.mock.calls.length > 0),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(await ledgerRows(publicId)).toBe(1);
    } finally {
      destroy.mockRestore();
    }
  });

  it('completes the takeover without waiting for the voice cleanup', async () => {
    const { email, publicId } = await registrantWithUploadedVoice();
    const destroy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockReturnValue(new Promise(() => undefined));
    try {
      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

      expect(await ledgerRows(publicId)).toBe(1);
      expect(
        await prisma.voice.findFirstOrThrow({ where: { publicId } }),
      ).toMatchObject({ isDeleted: true });
      await untilCleanupDone(() =>
        Promise.resolve(
          destroy.mock.calls.some(([destroyed]) => destroyed === publicId),
        ),
      );
    } finally {
      destroy.mockRestore();
    }
  });

  it("retires the registrant's cloned voices and upload reservations when the owner takes over", async () => {
    const email = nextEmail();
    await register(email);
    const { id } = await account(email);
    const voice = await prisma.voice.create({
      data: { userId: id, name: 'eve', type: 'uploaded' },
    });
    const kid = await prisma.kid.create({
      data: { parentId: id, name: 'Kid', preferredVoiceId: voice.id },
    });
    await prisma.user.update({
      where: { id },
      data: { preferredVoiceId: voice.id },
    });
    await prisma.userUsage.create({
      data: {
        userId: id,
        currentMonth: '2026-12',
        selectedSecondVoiceId: voice.id,
      },
    });
    await prisma.userUpload.create({
      data: { userId: id, bytes: 10, pending: true },
    });
    const keptAvatar = `avatars/${run}-kept-${seq}`;
    await prisma.userUpload.create({
      data: { userId: id, publicId: keptAvatar, bytes: 10 },
    });

    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

    expect(
      await prisma.voice.findUniqueOrThrow({ where: { id: voice.id } }),
    ).toMatchObject({ isDeleted: true });
    expect((await account(email)).preferredVoiceId).toBeNull();
    expect(
      await prisma.kid.findUniqueOrThrow({ where: { id: kid.id } }),
    ).toMatchObject({ preferredVoiceId: null, isDeleted: false });
    expect(
      await prisma.userUsage.findUniqueOrThrow({ where: { userId: id } }),
    ).toMatchObject({ selectedSecondVoiceId: null });
    expect(
      await prisma.userUpload.findMany({
        where: { userId: id },
        select: { publicId: true, pending: true },
      }),
    ).toEqual([{ publicId: keptAvatar, pending: false }]);
  });

  it("clears other accounts' references to the registrant's retired voice", async () => {
    const email = nextEmail();
    await register(email);
    const { id } = await account(email);
    const voice = await prisma.voice.create({
      data: { userId: id, name: 'eve', type: 'uploaded' },
    });
    const other = await prisma.user.create({
      data: {
        email: nextEmail(),
        passwordHash: 'x',
        preferredVoiceId: voice.id,
      },
    });
    const otherKid = await prisma.kid.create({
      data: { parentId: other.id, name: 'Kid', preferredVoiceId: voice.id },
    });
    await prisma.userUsage.create({
      data: {
        userId: other.id,
        currentMonth: '2026-12',
        selectedSecondVoiceId: voice.id,
      },
    });

    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: other.id } }),
    ).toMatchObject({ preferredVoiceId: null });
    expect(
      await prisma.kid.findUniqueOrThrow({ where: { id: otherKid.id } }),
    ).toMatchObject({ preferredVoiceId: null });
    expect(
      await prisma.userUsage.findUniqueOrThrow({ where: { userId: other.id } }),
    ).toMatchObject({ selectedSecondVoiceId: null });
  });

  it("does not serve another account a cached kid list naming the registrant's retired voice", async () => {
    const email = nextEmail();
    await register(email);
    const { id } = await account(email);
    const voice = await prisma.voice.create({
      data: {
        userId: id,
        name: 'eve',
        type: 'uploaded',
        elevenLabsVoiceId: `el-${run}-${seq}`,
      },
    });
    const other = await prisma.user.create({
      data: { email: nextEmail(), passwordHash: 'x' },
    });
    const otherKid = await prisma.kid.create({
      data: { parentId: other.id, name: 'Kid', preferredVoiceId: voice.id },
    });
    const kids = new KidService(
      new PrismaKidRepository(prisma as unknown as PrismaService),
      {} as VoiceService,
      cache,
      new EventEmitter2(),
    );
    expect(await kids.findAllByUser(other.id)).toEqual([
      expect.objectContaining({ preferredVoiceId: voice.elevenLabsVoiceId }),
    ]);

    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

    expect(await kids.findAllByUser(other.id)).toEqual([
      expect.objectContaining({ id: otherKid.id, preferredVoiceId: null }),
    ]);
  });

  it("does not serve the owner a cached kid list naming the registrant's retired voice", async () => {
    const email = nextEmail();
    await register(email);
    const { id } = await account(email);
    const voice = await prisma.voice.create({
      data: {
        userId: id,
        name: 'eve',
        type: 'uploaded',
        elevenLabsVoiceId: `el-${run}-${seq}`,
      },
    });
    const kid = await prisma.kid.create({
      data: { parentId: id, name: 'Kid', preferredVoiceId: voice.id },
    });
    const kids = new KidService(
      new PrismaKidRepository(prisma as unknown as PrismaService),
      {} as VoiceService,
      cache,
      new EventEmitter2(),
    );
    expect(await kids.findAllByUser(id)).toEqual([
      expect.objectContaining({ preferredVoiceId: `el-${run}-${seq}` }),
    ]);

    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

    expect(await kids.findAllByUser(id)).toEqual([
      expect.objectContaining({ id: kid.id, preferredVoiceId: null }),
    ]);
  });

  it('does not let a kid list read from before the takeover refill the cache after it', async () => {
    const email = nextEmail();
    await register(email);
    const { id } = await account(email);
    const voice = await prisma.voice.create({
      data: {
        userId: id,
        name: 'eve',
        type: 'uploaded',
        elevenLabsVoiceId: `el-${run}-${seq}`,
      },
    });
    const kid = await prisma.kid.create({
      data: { parentId: id, name: 'Kid', preferredVoiceId: voice.id },
    });
    const repository = new PrismaKidRepository(
      prisma as unknown as PrismaService,
    );
    const kids = new KidService(
      repository,
      {} as VoiceService,
      cache,
      new EventEmitter2(),
    );
    const readKids = repository.findAllByParentId.bind(repository);
    let readFinished!: () => void;
    const finishedReading = new Promise<void>((resolve) => {
      readFinished = resolve;
    });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    jest
      .spyOn(repository, 'findAllByParentId')
      .mockImplementationOnce(async (parentId: string) => {
        const rows = await readKids(parentId);
        readFinished();
        await resumed;
        return rows;
      });

    const staleRead = kids.findAllByUser(id);
    await finishedReading;
    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);
    resume();
    await staleRead;

    expect(await kids.findAllByUser(id)).toEqual([
      expect.objectContaining({ id: kid.id, preferredVoiceId: null }),
    ]);
  });

  it.each([
    ['account_created', 'email_verified'],
    ['email_verified', 'email_verified'],
    ['profile_setup', 'profile_setup'],
    ['pin_setup', 'profile_setup'],
  ] as const)(
    'moves onboarding from %s to %s so the owner can set their own PIN',
    async (from, to) => {
      const email = nextEmail();
      await register(email);
      await prisma.user.update({
        where: { email },
        data: { onboardingStatus: from },
      });

      expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

      expect((await account(email)).onboardingStatus).toBe(to);
    },
  );

  it('neither links nor verifies the account when Google reports the email unverified', async () => {
    const email = nextEmail();
    const attacker = await register(email);

    const res = await googleSignIn(email, `g-${email}`, false);

    expect(res.status).toBe(401);
    const stored = await account(email);
    expect(stored.googleId).toBeNull();
    expect(stored.isEmailVerified).toBe(false);
    expect((await refresh(attacker.refreshToken)).status).toBe(201);
  });

  it('keeps the password and other sessions of an already verified account', async () => {
    const email = nextEmail();
    const first = await register(email);
    await prisma.user.update({
      where: { email },
      data: { isEmailVerified: true },
    });

    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);

    expect((await passwordLogin(email)).status).toBe(200);
    expect((await refresh(first.refreshToken)).status).toBe(201);
    expect((await authed(first.jwt)).status).toBe(200);
  });

  it('gives a registration the owner reclaimed before its tokens were issued no session', async () => {
    const email = nextEmail();
    let reachedEmail!: () => void;
    const atEmail = new Promise<void>((resolve) => (reachedEmail = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    sendVerification.mockImplementationOnce(async () => {
      reachedEmail();
      await held;
    });

    const registration = http()
      .post('/api/v1/auth/register')
      .send({ email, password: attackerPassword, fullName: 'Eve Attacker' })
      .then((res) => res);
    await atEmail;
    const owner = await googleSignIn(email, `g-${email}`);
    release();
    const res = await registration;

    expect(owner.status).toBe(200);
    expect(res.status).toBe(401);
    const { id } = await account(email);
    expect(await prisma.session.count({ where: { userId: id } })).toBe(1);
  });

  it('lists the email sign-in method for a fresh registration', async () => {
    const email = nextEmail();
    const session = await register(email);

    const res = await authed(session.jwt);

    expect(res.status).toBe(200);
    expect(
      res.body.data.data.map(({ provider }: { provider: string }) => provider),
    ).toEqual(['email']);
  });

  it('restores the email sign-in method once the owner resets the password of a reclaimed account', async () => {
    app.get<RedisService, { client: unknown }>(RedisService).client =
      new FakeRedisClient();
    const email = nextEmail();
    await register(email);
    expect((await googleSignIn(email, `g-${email}`)).status).toBe(200);
    const codes: string[] = [];
    const capture = ({ resetToken }: { resetToken: string }) =>
      codes.push(resetToken);
    const events = app.get(EventEmitter2);
    events.on('password.reset_requested', capture);
    try {
      expect(
        (
          await http()
            .post('/api/v1/auth/request-password-reset')
            .send({ email })
        ).status,
      ).toBe(200);
    } finally {
      events.off('password.reset_requested', capture);
    }

    const reset = await http()
      .post('/api/v1/auth/reset-password')
      .send({ token: codes[0], email, newPassword: 'N3w#Owner1' });
    const owner: Session = (await googleSignIn(email, `g-${email}`)).body.data;
    const linked = await authed(owner.jwt);
    const unlink = await http()
      .delete('/api/v1/auth/unlink/google')
      .set(bearer(owner.jwt));

    expect(reset.status).toBe(200);
    expect(
      linked.body.data.data.map(
        ({ provider }: { provider: string }) => provider,
      ),
    ).toEqual(['email', 'google']);
    expect(unlink.status).toBe(200);
    expect((await account(email)).googleId).toBeNull();
    expect(
      (
        await http()
          .post('/api/v1/auth/login')
          .send({ email, password: 'N3w#Owner1' })
      ).status,
    ).toBe(200);
  });
});
