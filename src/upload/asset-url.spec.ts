import { escapesCloudinaryPath, publicIdsInUrl } from './asset-url';

describe('publicIdsInUrl', () => {
  const base = 'https://res.cloudinary.com/demo/image/upload';

  it('names the asset of a delivery url, with and without its extension', () => {
    expect(publicIdsInUrl(`${base}/v1/storytime/avatars/foo.png`)).toEqual(
      expect.arrayContaining([
        'storytime/avatars/foo',
        'storytime/avatars/foo.png',
      ]),
    );
  });

  it('ignores transformations, the version, the query and the fragment', () => {
    const ids = publicIdsInUrl(
      `${base}/w_100,h_100,c_fill/v17/storytime/avatars/foo.png?_a=1#x`,
    );

    expect(ids).toContain('storytime/avatars/foo');
    expect(ids.some((id) => id.includes('?') || id.includes('#'))).toBe(false);
  });

  it('does not name a different asset whose id only starts with the same text', () => {
    expect(
      publicIdsInUrl(`${base}/v1/storytime/avatars/foo-extra.png`),
    ).not.toContain('storytime/avatars/foo');
  });

  it.each([
    'storytime/avatars/foo.png',
    'https://example.org/storytime/avatars/foo.png',
    'https://notcloudinary.com/storytime/avatars/foo.png',
  ])('names nothing for %s, which is not a Cloudinary url', (url) => {
    expect(publicIdsInUrl(url)).toEqual([]);
  });

  it('names at most the last eight segments of a very deep path', () => {
    const ids = publicIdsInUrl(
      `${base}/${'a/'.repeat(10_000)}storytime/avatars/foo.png`,
    );

    expect(ids).toContain('storytime/avatars/foo');
    expect(ids.length).toBeLessThanOrEqual(16);
  });
});

describe('escapesCloudinaryPath', () => {
  it.each([
    'https://res.cloudinary.com/demo/image/upload/v1/%73torytime/avatars/foo.png',
    'https://res-1.cloudinary.com/demo/image/upload/v1/storytime/avatars/f%6Fo.png',
    'https://res.cloudinary.com/demo/image/upload/v1/storytime\\avatars/foo.png',
    'https://res%2Ecloudinary.com/demo/image/upload/v1/storytime/avatars/foo.png',
  ])('flags %s', (url) => {
    expect(escapesCloudinaryPath(url)).toBe(true);
  });

  it.each([
    'https://res.cloudinary.com/demo/image/upload/v1/storytime/avatars/foo.png?a=%20',
    'https://image.pollinations.ai/prompt/cute%20cartoon%20bunny',
    'https://notcloudinary.com/x/%73torytime/avatars/foo.png',
    'not a url %73',
  ])('accepts %s', (url) => {
    expect(escapesCloudinaryPath(url)).toBe(false);
  });
});
