import { BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { v2 as cloudinary } from 'cloudinary';
import { PrismaService } from '@/prisma/prisma.service';
import { UploadService } from '@/upload/upload.service';
import { AvatarService } from './avatar.service';
import { PrismaAvatarRepository } from './repositories/prisma-avatar.repository';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('attaching an avatar image by url (real Postgres)', () => {
  const prisma = new PrismaService();
  const raw = new PrismaClient();
  const service = new AvatarService(
    new PrismaAvatarRepository(prisma),
    new UploadService(prisma),
  );
  const tag = `aurl_${Date.now()}`;
  let n = 0;
  let userId: string;

  const urlOf = (publicId: string) =>
    `https://res.cloudinary.com/demo/image/upload/v1/${publicId}.png`;
  const ledger = (publicId: string, pending: boolean) =>
    raw.userUpload.create({
      data: { userId, publicId, resourceType: 'image', bytes: 1, pending },
    });
  const noFile = undefined as unknown as Express.Multer.File;

  beforeEach(async () => {
    userId = (
      await raw.user.create({
        data: { email: `${tag}_${n++}@example.com`, passwordHash: 'x' },
      })
    ).id;
  });

  afterAll(async () => {
    await raw.avatar.deleteMany({ where: { name: { startsWith: tag } } });
    await raw.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
    await raw.$disconnect();
  });

  it('refuses a system avatar whose url is an image owed a deletion', async () => {
    const publicId = `avatars/${tag}_owed_${n}`;
    await ledger(publicId, true);

    await expect(
      service.createAvatar(
        { name: `${tag}_a${n}`, url: urlOf(publicId) },
        noFile,
        true,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await raw.avatar.count({ where: { name: `${tag}_a${n}` } })).toBe(0);
  });

  it('refuses a percent-encoded Cloudinary url with 400 before any lookup', async () => {
    await expect(
      service.createAvatar(
        {
          name: `${tag}_e${n}`,
          url: urlOf(`avatars/${tag}_enc_${n}`).replace(
            '/avatars/',
            '/%61vatars/',
          ),
        },
        noFile,
        true,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await raw.avatar.count({ where: { name: `${tag}_e${n}` } })).toBe(0);
  });

  it('creates a system avatar from a percent-encoded url on another host', async () => {
    const url = 'https://image.pollinations.ai/prompt/cute%20cartoon%20bunny';

    const avatar = await service.createAvatar(
      { name: `${tag}_g${n}`, url },
      noFile,
      true,
    );

    expect(avatar.url).toBe(url);
  });

  it('creates a system avatar from an image whose id only starts like an owed one', async () => {
    const publicId = `avatars/${tag}_pre_${n}`;
    await ledger(publicId, true);

    const avatar = await service.createAvatar(
      { name: `${tag}_f${n}`, url: urlOf(`${publicId}-extra`) },
      noFile,
      true,
    );

    expect(avatar.url).toBe(urlOf(`${publicId}-extra`));
  });

  it('creates a system avatar from another host whose path names an owed upload', async () => {
    const publicId = `avatars/${tag}_host_${n}`;
    await ledger(publicId, true);
    const url = `https://example.org/${publicId}.png`;

    const avatar = await service.createAvatar(
      { name: `${tag}_h${n}`, url },
      noFile,
      true,
    );

    expect(avatar.url).toBe(url);
  });

  it('creates a system avatar from an image in a folder that ends like an owed one', async () => {
    const publicId = `avatars/${tag}_deep_${n}`;
    await ledger(publicId, true);
    const url = urlOf(`other/${publicId}`);

    const avatar = await service.createAvatar(
      { name: `${tag}_i${n}`, url },
      noFile,
      true,
    );

    expect(avatar.url).toBe(url);
  });

  describe('with a configured cloud', () => {
    const configured = cloudinary.config().cloud_name;
    beforeEach(() => {
      cloudinary.config({ cloud_name: 'demo' });
    });
    afterEach(() => {
      cloudinary.config({ cloud_name: configured });
    });

    it('creates a system avatar from another cloud with the id of an owed upload', async () => {
      const publicId = `avatars/${tag}_cloud_${n}`;
      await ledger(publicId, true);
      const url = urlOf(publicId).replace('/demo/', '/another/');

      const avatar = await service.createAvatar(
        { name: `${tag}_j${n}`, url },
        noFile,
        true,
      );

      expect(avatar.url).toBe(url);
    });

    it('still refuses an owed upload on the configured cloud', async () => {
      const publicId = `avatars/${tag}_own_${n}`;
      await ledger(publicId, true);

      await expect(
        service.createAvatar(
          { name: `${tag}_k${n}`, url: urlOf(publicId) },
          noFile,
          true,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  it('creates a system avatar from a url the ledger does not hold', async () => {
    const avatar = await service.createAvatar(
      { name: `${tag}_b${n}`, url: urlOf(`avatars/${tag}_free_${n}`) },
      noFile,
      true,
    );

    expect(avatar.url).toBe(urlOf(`avatars/${tag}_free_${n}`));
  });

  it('creates a system avatar from a recorded upload that is not being deleted', async () => {
    const publicId = `avatars/${tag}_kept_${n}`;
    await ledger(publicId, false);

    const avatar = await service.createAvatar(
      { name: `${tag}_c${n}`, url: urlOf(publicId) },
      noFile,
      true,
    );

    expect(avatar.url).toBe(urlOf(publicId));
  });

  it('refuses to point an avatar at an image owed a deletion', async () => {
    const avatar = await raw.avatar.create({
      data: {
        name: `${tag}_d${n}`,
        url: 'https://cdn/old.png',
        isSystemAvatar: true,
      },
    });
    const publicId = `avatars/${tag}_owed2_${n}`;
    await ledger(publicId, true);

    await expect(
      service.updateAvatar(avatar.id, { url: urlOf(publicId) }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(
      (await raw.avatar.findUniqueOrThrow({ where: { id: avatar.id } })).url,
    ).toBe('https://cdn/old.png');
  });
});
