import { publicIdsInUrl } from './asset-url';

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

  it('names the same asset when its path is percent-encoded', () => {
    expect(
      publicIdsInUrl(`${base}/v1/%73torytime/avatars/f%6Fo.png`),
    ).toContain('storytime/avatars/foo');
  });

  it('decodes the valid escapes around a malformed one', () => {
    expect(
      publicIdsInUrl(`${base}/a%ZZb/%73torytime/avatars/foo.png`),
    ).toContain('storytime/avatars/foo');
  });

  it('does not throw on an escape that is not valid UTF-8', () => {
    expect(
      publicIdsInUrl(`${base}/%E0%A4%A/storytime/avatars/foo.png`),
    ).toContain('storytime/avatars/foo');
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

  it('names the asset of a url that is not absolute', () => {
    expect(publicIdsInUrl('storytime/avatars/foo?x=1#y')).toContain(
      'storytime/avatars/foo',
    );
  });
});
