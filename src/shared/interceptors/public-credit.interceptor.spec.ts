import { CallHandler, ExecutionContext, StreamableFile } from '@nestjs/common';
import { Readable } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import { lastValueFrom, of } from 'rxjs';
import { PublicCreditInterceptor } from './public-credit.interceptor';

const ctx = (url: string, type = 'http') =>
  ({
    getType: () => type,
    switchToHttp: () => ({ getRequest: () => ({ originalUrl: url, url }) }),
  }) as unknown as ExecutionContext;

const row = () => ({
  licenseCode: 'PD-US',
  sourceName: 'gutenberg',
  sourceUrl: 'https://x',
  attributionText: 'credit',
});
const run = (url: string, data: unknown) =>
  lastValueFrom(
    new PublicCreditInterceptor().intercept(ctx(url), {
      handle: () => of(data),
    } as CallHandler),
  );

describe('PublicCreditInterceptor', () => {
  it.each([
    '/api/v1/stories',
    '/api/v1/stories/abc',
    '/api/v1/guest/stories/abc',
    '/api/v1/favourites',
    '/api/v1/library?x=1',
    '/api/v1/stories/downloads',
  ])('masks provenance source fields on %s', async (url) => {
    const out: any = await run(url, { items: [{ story: row() }] });
    expect(out.items[0].story.sourceName).toBeNull();
    expect(out.items[0].story.sourceUrl).toBeNull();
    expect(out.items[0].story.attributionText).toBe('credit');
  });

  it.each([
    '/api/v1/admin/stories/abc',
    '/api/v1/admin/stories?x=1',
    '/admin/x',
    '/api/v1/Admin/stories',
    '/API/V1/ADMIN/stories/abc',
  ])('leaves admin responses alone: %s', async (url) => {
    const out: any = await run(url, { story: row() });
    expect(out.story.sourceName).toBe('gutenberg');
    expect(out.story.sourceUrl).toBe('https://x');
  });

  it('errors the response when a toJSON throws, as serialisation would', async () => {
    const bad = {
      toJSON: () => {
        throw new Error('boom');
      },
    };
    await expect(run('/api/v1/stories', { items: [bad] })).rejects.toThrow(
      'boom',
    );
  });

  it.each([
    ['a StreamableFile', () => new StreamableFile(Buffer.from('audio'))],
    ['a Buffer', () => Buffer.from('audio')],
    ['a stream', () => Readable.from(['audio'])],
    ['an ArrayBuffer', () => new ArrayBuffer(4)],
  ])('passes %s through untouched', async (_label, make) => {
    const body = make();
    expect(await run('/api/v1/stories/abc/audio', body)).toBe(body);
  });

  it('sends a plain JSON body with the provenance fields masked', async () => {
    const when = new Date(0);
    const out = await run('/api/v1/stories', { story: row(), when });
    expect(out).toEqual({
      story: { ...row(), sourceName: null, sourceUrl: null },
      when: when.toISOString(),
    });
  });

  it('does not treat a path that merely contains "admin" as admin', async () => {
    const out: any = await run('/api/v1/stories/administer', { s: row() });
    expect(out.s.sourceName).toBeNull();
  });

  it('is registered as a global APP_INTERCEPTOR in AppModule (source check, no app boot)', () => {
    const src = fs.readFileSync(path.resolve('src/app.module.ts'), 'utf8');
    expect(src).toMatch(
      /provide:\s*APP_INTERCEPTOR,\s*useClass:\s*PublicCreditInterceptor/,
    );
  });
});
