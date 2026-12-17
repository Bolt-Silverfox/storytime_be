import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { UploadService } from '@/upload/upload.service';
import { ElevenLabsTTSProvider } from './providers/eleven-labs-tts.provider';
import { RetainedUploadCleanup } from './retained-upload-cleanup.service';

const dbUrl = process.env.VOICE_CLEANUP_SCRATCH_DATABASE_URL;
const describeDb = dbUrl ? describe : describe.skip;

describeDb('RetainedUploadCleanup (real Postgres)', () => {
  const raw = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  const elevenLabs = { deleteVoice: jest.fn() };
  const uploads = { releaseRecorded: jest.fn() };
  const cleanup = new RetainedUploadCleanup(
    raw as unknown as PrismaService,
    elevenLabs as unknown as ElevenLabsTTSProvider,
    uploads as unknown as UploadService,
  );
  const tag = `retained_${Date.now()}`;
  const longAgo = () => new Date(Date.now() - 60 * 60 * 1000);
  let userId: string;
  let n = 0;

  beforeAll(async () => {
    userId = (
      await raw.user.create({
        data: { email: `${tag}@example.com`, passwordHash: 'x' },
      })
    ).id;
  });

  beforeEach(async () => {
    await raw.voice.deleteMany({ where: { userId } });
    elevenLabs.deleteVoice.mockReset().mockResolvedValue(undefined);
    uploads.releaseRecorded.mockReset().mockResolvedValue(true);
  });

  afterAll(async () => {
    await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
    await raw.$disconnect();
  });

  const voice = (data: {
    type?: string;
    url?: string | null;
    elevenLabsVoiceId?: string | null;
    publicId?: string | null;
    isDeleted?: boolean;
    deletedAt?: Date | null;
  }) =>
    raw.voice.create({
      data: {
        userId,
        name: `${tag}_${n++}`,
        type: 'uploaded',
        url: null,
        isDeleted: true,
        deletedAt: longAgo(),
        ...data,
      },
    });
  const retained = (ids: { elevenLabsVoiceId?: string; publicId?: string }) =>
    voice(ids);
  const row = (id: string) => raw.voice.findUnique({ where: { id } });

  it('deletes the clone and the file of a retained row, then removes the row', async () => {
    const kept = await retained({ elevenLabsVoiceId: 'el-1', publicId: 'p-1' });

    await cleanup.run();

    expect(elevenLabs.deleteVoice).toHaveBeenCalledWith('el-1');
    expect(uploads.releaseRecorded).toHaveBeenCalledWith('p-1', userId);
    expect(await row(kept.id)).toBeNull();
  });

  it('counts a file the ledger no longer records as already released', async () => {
    uploads.releaseRecorded.mockResolvedValue(false);
    const kept = await retained({ publicId: 'p-gone' });

    await cleanup.run();

    expect(await row(kept.id)).toBeNull();
  });

  it.each([
    [
      'the clone',
      () =>
        elevenLabs.deleteVoice.mockRejectedValue(new Error('provider down')),
      { elevenLabsVoiceId: 'el-2', publicId: null },
    ],
    [
      'the file',
      () => uploads.releaseRecorded.mockRejectedValue(new Error('cdn down')),
      { elevenLabsVoiceId: null, publicId: 'p-2' },
    ],
  ])(
    'keeps only the id of %s it could not delete for the next run',
    async (_label, fail, left) => {
      fail();
      const kept = await retained({
        elevenLabsVoiceId: 'el-2',
        publicId: 'p-2',
      });

      await cleanup.run();

      expect(await row(kept.id)).toMatchObject({ ...left, isDeleted: true });
    },
  );

  it('does not touch completed or registered voices, live reservations or rows retained moments ago', async () => {
    const untouched = await Promise.all([
      voice({ url: 'https://cdn/v.mp3', elevenLabsVoiceId: 'el-done' }),
      voice({ type: 'elevenlabs', elevenLabsVoiceId: 'el-library' }),
      voice({
        isDeleted: false,
        deletedAt: null,
        elevenLabsVoiceId: 'el-live',
      }),
      voice({ elevenLabsVoiceId: 'el-recent', deletedAt: new Date() }),
    ]);

    await cleanup.run();

    expect(elevenLabs.deleteVoice).not.toHaveBeenCalled();
    expect(uploads.releaseRecorded).not.toHaveBeenCalled();
    for (const v of untouched) {
      expect(await row(v.id)).toMatchObject({
        elevenLabsVoiceId: v.elevenLabsVoiceId,
      });
    }
  });

  it('lets two concurrent runs delete each retained clone once', async () => {
    await Promise.all(
      [0, 1, 2, 3].map((i) => retained({ elevenLabsVoiceId: `el-c${i}` })),
    );

    await Promise.all([cleanup.run(), cleanup.run()]);

    expect(elevenLabs.deleteVoice).toHaveBeenCalledTimes(4);
    expect(await raw.voice.count({ where: { userId } })).toBe(0);
  });
});
