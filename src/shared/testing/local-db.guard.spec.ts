import {
  canRunDestructiveDbTests,
  gutenbergImportScratchDbUrl,
} from './local-db.guard';

describe('canRunDestructiveDbTests', () => {
  it.each([
    'postgresql://u:p@localhost:5432/db',
    'postgresql://u:p@127.0.0.1:5432/db',
    'postgresql://u:p@[::1]:5432/db',
  ])('allows a local database: %s', (url) => {
    expect(canRunDestructiveDbTests(url)).toBe(true);
  });

  it.each([
    undefined,
    '',
    'postgresql://u:p@db.prod.example.com:5432/db',
    'postgresql://u:p@10.0.0.5:5432/db',
    'not a url',
  ])('refuses a missing, remote or unparseable database: %s', (url) => {
    expect(canRunDestructiveDbTests(url)).toBe(false);
  });
});

describe('gutenbergImportScratchDbUrl', () => {
  const local = 'postgresql://u:p@localhost:5432/scratch';

  it('ignores DATABASE_URL, even when it is local', () => {
    expect(gutenbergImportScratchDbUrl({ DATABASE_URL: local })).toBe(
      undefined,
    );
  });

  it('returns the dedicated scratch URL when it is local', () => {
    expect(
      gutenbergImportScratchDbUrl({
        GUTENBERG_IMPORT_SCRATCH_DATABASE_URL: local,
      }),
    ).toBe(local);
  });

  it('refuses a remote scratch URL', () => {
    expect(
      gutenbergImportScratchDbUrl({
        GUTENBERG_IMPORT_SCRATCH_DATABASE_URL:
          'postgresql://u:p@db.prod.example.com:5432/db',
      }),
    ).toBe(undefined);
  });
});
