import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { createCache } from 'cache-manager';
import { Server } from 'http';
import request from 'supertest';
import { PrismaService } from '@/prisma/prisma.service';
import { AnalyticsService } from '@/analytics/analytics.service';
import { AuthSessionGuard } from '@/shared/guards/auth.guard';
import { VoiceService } from '@/voice/voice.service';
import { KidController } from './kid.controller';
import { KidService } from './kid.service';
import { KID_REPOSITORY } from './repositories';
import { PrismaKidRepository } from './repositories/prisma-kid.repository';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('kid voice references (real Postgres)', () => {
  const prisma = new PrismaService();
  const tag = `kidvoice_${Date.now()}`;
  let app: INestApplication;
  let counter = 0;
  let parentId: string;

  const http = () => request(app.getHttpServer() as Server);
  const newUser = async () =>
    (
      await prisma.user.create({
        data: { email: `${tag}_${counter++}@example.com`, passwordHash: 'x' },
      })
    ).id;
  const voiceOf = async (
    userId: string | null,
    extra: { isDeleted?: boolean; url?: string | null } = {},
  ) =>
    (
      await prisma.voice.create({
        data: {
          userId,
          name: 'Dad',
          type: 'uploaded',
          url: 'https://cdn/v.mp3',
          ...extra,
        },
      })
    ).id;
  const kidsOf = (userId: string) =>
    prisma.kid.findMany({ where: { parentId: userId } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [KidController],
      providers: [
        KidService,
        { provide: KID_REPOSITORY, useValue: new PrismaKidRepository(prisma) },
        { provide: VoiceService, useValue: {} },
        { provide: AnalyticsService, useValue: {} },
        { provide: CACHE_MANAGER, useValue: createCache() },
        { provide: EventEmitter2, useValue: new EventEmitter2() },
      ],
    })
      .overrideGuard(AuthSessionGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest<{
            authUserData: { userId: string };
          }>().authUserData = { userId: parentId };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
  });

  beforeEach(async () => {
    parentId = await newUser();
  });

  afterAll(async () => {
    await prisma.kid.deleteMany({
      where: { parent: { email: { startsWith: tag } } },
    });
    await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.voice.deleteMany({
      where: { userId: null, name: 'Dad', url: 'https://cdn/v.mp3' },
    });
    await app?.close();
    await prisma.$disconnect();
  });

  it('creates kids from the documented fields', async () => {
    const res = await http()
      .post('/auth/kids')
      .send([{ name: 'Ada', ageRange: '4-6' }]);

    expect(res.status).toBe(201);
    expect(await kidsOf(parentId)).toEqual([
      expect.objectContaining({ name: 'Ada', preferredVoiceId: null }),
    ]);
  });

  it("does not create a kid pointing at another account's voice", async () => {
    const otherVoice = await voiceOf(await newUser());

    const res = await http()
      .post('/auth/kids')
      .send([{ name: 'Ada', ageRange: '4-6', preferredVoiceId: otherVoice }]);

    expect(res.status).toBe(400);
    expect(await kidsOf(parentId)).toEqual([]);
  });

  it.each([
    ['a retired voice', { isDeleted: true }],
    ['a voice whose upload has not finished', { url: null }],
  ])('does not point a kid at %s', async (_label, state) => {
    const kid = await prisma.kid.create({
      data: { parentId, name: 'Ada', ageRange: '4-6' },
    });
    const voice = await voiceOf(parentId, state);

    const res = await http()
      .put(`/auth/kids/${kid.id}`)
      .send({ preferredVoiceId: voice });

    expect(res.status).toBe(404);
    expect(
      (await prisma.kid.findUniqueOrThrow({ where: { id: kid.id } }))
        .preferredVoiceId,
    ).toBeNull();
  });

  it("points a kid at the parent's own finished voice", async () => {
    const kid = await prisma.kid.create({
      data: { parentId, name: 'Ada', ageRange: '4-6' },
    });
    const voice = await voiceOf(parentId);

    const res = await http()
      .put(`/auth/kids/${kid.id}`)
      .send({ preferredVoiceId: voice });

    expect(res.status).toBe(200);
    expect(
      (await prisma.kid.findUniqueOrThrow({ where: { id: kid.id } }))
        .preferredVoiceId,
    ).toBe(voice);
  });
});
