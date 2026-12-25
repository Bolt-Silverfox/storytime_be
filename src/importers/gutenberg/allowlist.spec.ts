import {
  validateAllowList,
  effectiveStatus,
  GUTENBERG_ALLOWLIST,
} from './allowlist';
import { AllowListEntry } from './allowlist.types';
import { GUTENBERG_REFERENCE } from './gutenberg-text';

const base = (over: Partial<AllowListEntry> = {}): AllowListEntry => ({
  ebookId: '1',
  title: 'T',
  authorName: 'A',
  firstPublished: 1900,
  status: 'approved',
  flags: [],
  ageMin: 4,
  ageMax: 7,
  categories: [],
  themes: [],
  description: 'd',
  expect: { title: 't', author: 'a' },
  pdJustification: 'x',
  idVerified: true,
  ...over,
});

describe('allow-list rules', () => {
  const NOW = new Date('2026-11-01T00:00:00Z');

  it('approved plain entry stays approved', () => {
    expect(effectiveStatus(base(), NOW)).toEqual({
      status: 'approved',
      editorNotes: [],
    });
  });

  it('dated-content flag forces needs-editorial-retell', () => {
    expect(effectiveStatus(base({ flags: ['dated-content'] }), NOW)).toEqual({
      status: 'needs-editorial-retell',
      reason: expect.stringMatching(/dated-content/),
    });
  });

  it('translator without a death year is needs-review', () => {
    const r = effectiveStatus(base({ translator: { name: 'X' } }), NOW);
    expect(r.status).toBe('needs-review');
  });

  it('translator dead less than 70 full years is needs-review (life+70)', () => {
    expect(
      effectiveStatus(base({ translator: { name: 'H', deathYear: 1956 } }), NOW)
        .status,
    ).toBe('needs-review');
    expect(
      effectiveStatus(base({ translator: { name: 'H', deathYear: 1955 } }), NOW)
        .status,
    ).toBe('approved');
  });

  it('explicit needs-review / excluded win and carry the reason', () => {
    expect(
      effectiveStatus(base({ status: 'excluded', statusReason: 'no' }), NOW),
    ).toEqual({ status: 'excluded', reason: 'no' });
    expect(
      effectiveStatus(
        base({
          status: 'needs-review',
          statusReason: 'check',
          flags: ['dated-content'],
        }),
        NOW,
      ),
    ).toEqual({ status: 'needs-review', reason: 'check' });
  });

  it('validateAllowList rejects duplicates, bad ids, bad ages, Gutenberg in public fields', () => {
    expect(() => validateAllowList([base(), base()])).toThrow(/duplicate/i);
    expect(() => validateAllowList([base({ ebookId: '../x' })])).toThrow(/id/i);
    expect(() => validateAllowList([base({ ageMin: 9, ageMax: 3 })])).toThrow(
      /age/i,
    );
    expect(() =>
      validateAllowList([base({ title: 'Project Gutenberg Tales' })]),
    ).toThrow(/reference/i);
    expect(() => validateAllowList([base({ status: 'excluded' })])).toThrow(
      /statusReason/,
    );
    expect(() =>
      validateAllowList([base({ firstPublished: 1950, status: 'approved' })]),
    ).toThrow(/pre-1931|published/i);
  });

  it.each([NaN, -Infinity, Infinity, 1900.5])(
    'rejects an approved entry whose firstPublished is %s',
    (firstPublished) => {
      expect(() =>
        validateAllowList([base({ firstPublished, status: 'approved' })]),
      ).toThrow(/first publication/i);
    },
  );

  it.each([NaN, Infinity, 1900.5])(
    'a translator death year of %s is needs-review, never approved',
    (deathYear) => {
      const r = effectiveStatus(
        base({ translator: { name: 'H', deathYear } }),
        NOW,
      );
      expect(r.status).toBe('needs-review');
    },
  );

  it.each([
    [0, 7],
    [4, 13],
    [4.5, 7],
    [4, NaN],
  ])('validateAllowList rejects the age band %s to %s', (ageMin, ageMax) => {
    expect(() => validateAllowList([base({ ageMin, ageMax })])).toThrow(
      /age band/,
    );
  });

  it.each([0, 13, 2.5, NaN])(
    'validateAllowList rejects difficultyLevel %s',
    (difficultyLevel) => {
      expect(() => validateAllowList([base({ difficultyLevel })])).toThrow(
        /difficulty/i,
      );
    },
  );

  it.each([undefined, 1, 12])(
    'validateAllowList accepts difficultyLevel %s',
    (difficultyLevel) => {
      expect(() =>
        validateAllowList([base({ difficultyLevel })]),
      ).not.toThrow();
    },
  );

  it('violence flag alone does not block import but yields an editor note', () => {
    const r = effectiveStatus(base({ flags: ['violence'] }), NOW);
    expect(r).toEqual({
      status: 'approved',
      editorNotes: [expect.stringMatching(/violence/i)],
    });
  });

  it.each([
    [
      'a translator without an expected header translator',
      { translator: { name: 'Bram Sample', deathYear: 1900 } },
    ],
    [
      'an expected header translator without a listed translator',
      { expect: { title: 't', author: 'a', translator: 'Bram Sample' } },
    ],
    [
      'an expected header translator who is not the listed translator',
      {
        translator: { name: 'George Fyler Townsend', deathYear: 1900 },
        expect: { title: 't', author: 'a', translator: 'Hersholt' },
      },
    ],
    [
      'an expected header translator with no name in it',
      {
        translator: { name: 'George Fyler Townsend', deathYear: 1900 },
        expect: { title: 't', author: 'a', translator: '---' },
      },
    ],
    [
      'a whitespace-only expected header translator',
      {
        translator: { name: 'George Fyler Townsend', deathYear: 1900 },
        expect: { title: 't', author: 'a', translator: '   ' },
      },
    ],
  ])('validateAllowList rejects %s', (_n, over) => {
    expect(() => validateAllowList([base(over)])).toThrow(/translator/i);
  });

  it('validateAllowList accepts an expected translator that is the surname of the listed one', () => {
    expect(() =>
      validateAllowList([
        base({
          translator: { name: 'George Fyler Townsend', deathYear: 1900 },
          expect: { title: 't', author: 'a', translator: 'Townsend' },
        }),
      ]),
    ).not.toThrow();
  });

  it.each(['George Townsend', 'Townsend George', 'Fyler  Townsend'])(
    'validateAllowList rejects the expected translator %s, which the header check would not find in the listed name',
    (translator) => {
      expect(() =>
        validateAllowList([
          base({
            translator: { name: 'George Fyler Townsend', deathYear: 1900 },
            expect: { title: 't', author: 'a', translator },
          }),
        ]),
      ).toThrow(/translator/i);
    },
  );

  it.each(['Fyler Townsend', 'TOWNSEND', '\uff34ownsend'])(
    'validateAllowList accepts the expected translator %s, which the header check finds in the listed name',
    (translator) => {
      expect(() =>
        validateAllowList([
          base({
            translator: { name: 'George Fyler Townsend', deathYear: 1900 },
            expect: { title: 't', author: 'a', translator },
          }),
        ]),
      ).not.toThrow();
    },
  );

  it.each([
    ['expect.title', { expect: { title: ' Alice', author: 'a' } }],
    ['expect.title', { expect: { title: 'Wizard  of Oz', author: 'a' } }],
    ['expect.author', { expect: { title: 't', author: 'Baum ' } }],
    ['expect.author', { expect: { title: 't', author: 'L.\tBaum' } }],
  ])(
    'validateAllowList rejects an %s with spacing a header field cannot contain',
    (_f, over) => {
      expect(() => validateAllowList([base(over)])).toThrow(/spacing/);
    },
  );

  it.each([NaN, Infinity, 1900.5, '1900' as unknown as number, 2027])(
    'validateAllowList rejects a translator death year of %s',
    (deathYear) => {
      expect(() =>
        validateAllowList(
          [
            base({
              status: 'needs-review',
              statusReason: 'r',
              translator: { name: 'H', deathYear },
              expect: { title: 't', author: 'a', translator: 'H' },
            }),
          ],
          NOW,
        ),
      ).toThrow(/death year/);
    },
  );

  it.each([NaN, 1900.5, '1900' as unknown as number, 2027])(
    'validateAllowList rejects a first publication year of %s on any entry',
    (firstPublished) => {
      expect(() =>
        validateAllowList(
          [base({ status: 'needs-review', statusReason: 'r', firstPublished })],
          NOW,
        ),
      ).toThrow(/first publication/);
    },
  );

  it('validateAllowList accepts a death year in the current year', () => {
    expect(() =>
      validateAllowList(
        [
          base({
            status: 'needs-review',
            statusReason: 'r',
            translator: { name: 'H', deathYear: 2026 },
            expect: { title: 't', author: 'a', translator: 'H' },
          }),
        ],
        NOW,
      ),
    ).not.toThrow();
  });

  it.each(['not a date', '2026-13-01', ''])(
    'validateAllowList refuses to run against an invalid date (%s)',
    (d) => {
      expect(() => validateAllowList([base()], new Date(d))).toThrow(/date/);
    },
  );

  it.each(['not a date', '2026-13-01'])(
    'a translator still inside life+70 is needs-review, not approved, when the date is invalid (%s)',
    (d) => {
      const r = effectiveStatus(
        base({ translator: { name: 'H', deathYear: 1990 } }),
        new Date(d),
      );
      expect(r.status).toBe('needs-review');
    },
  );

  it.each([
    ['an expect.title', { expect: { title: '   ', author: 'a' } }],
    ['an expect.title', { expect: { title: '--', author: 'a' } }],
    ['an expect.author', { expect: { title: 't', author: ' ' } }],
    ['an expect.author', { expect: { title: 't', author: '.' } }],
    ['a pdJustification', { pdJustification: '  ' }],
  ])('validateAllowList rejects %s with no words in it', (_f, over) => {
    expect(() => validateAllowList([base(over)])).toThrow(/required/);
  });

  it.each([
    ['a title', { title: '' }],
    ['a title', { title: '  ' }],
    ['an authorName', { authorName: '' }],
    ['a description', { description: ' - ' }],
    ['an illustrator', { illustrator: '  ' }],
  ])('validateAllowList rejects %s with no words in it', (_f, over) => {
    expect(() => validateAllowList([base(over)])).toThrow(/needs words/);
  });

  it('validateAllowList rejects a whitespace-only statusReason', () => {
    expect(() =>
      validateAllowList([base({ status: 'excluded', statusReason: '   ' })]),
    ).toThrow(/statusReason/);
  });

  it('validateAllowList accepts a translator listed and expected together', () => {
    expect(() =>
      validateAllowList([
        base({
          translator: { name: 'Bram Sample', deathYear: 1900 },
          expect: { title: 't', author: 'a', translator: 'Bram Sample' },
        }),
      ]),
    ).not.toThrow();
  });

  it.each([
    ['a zero-width character', 'Gutenb\u200berg Tales'],
    ['a soft hyphen', 'Guten\u00adberg Tales'],
    ['a look-alike letter', 'Gutenbe\u0433g Tales'],
  ])(
    'validateAllowList rejects a source reference hidden by %s',
    (_n, title) => {
      expect(() => validateAllowList([base({ title })])).toThrow(/source-site/);
    },
  );

  it('validateAllowList rejects a source reference split across two public fields', () => {
    expect(() =>
      validateAllowList([
        base({ title: 'Tales Distributed', authorName: 'Proofreading Team' }),
      ]),
    ).toThrow(/source-site/);
  });

  it('validateAllowList requires idVerified to be a boolean', () => {
    expect(() =>
      validateAllowList([base({ idVerified: undefined as never })]),
    ).toThrow(/idVerified/);
  });

  describe('shipped allow-list', () => {
    it('passes validation and has no Gutenberg reference in any public field', () => {
      expect(() => validateAllowList(GUTENBERG_ALLOWLIST)).not.toThrow();
      for (const e of GUTENBERG_ALLOWLIST) {
        const pub = [
          e.title,
          e.authorName,
          e.description,
          e.translator?.name,
          e.illustrator,
        ].join(' ');
        expect(pub).not.toMatch(GUTENBERG_REFERENCE);
      }
    });
    it('no entry claims its id is verified (all ids were entered from memory)', () => {
      expect(GUTENBERG_ALLOWLIST.every((e) => e.idVerified === false)).toBe(
        true,
      );
    });
    it('Aesop (21) is not approved: racist fable and ~300-fable anthology', () => {
      const e = GUTENBERG_ALLOWLIST.find((x) => x.ebookId === '21')!;
      expect(e.flags).toContain('dated-content');
      expect(effectiveStatus(e, NOW).status).toBe('needs-review');
      expect(e.statusReason).toMatch(/split|anthology|fable/i);
    });
    it('Oz (55) carries a violence flag but stays an editorial call', () => {
      const e = GUTENBERG_ALLOWLIST.find((x) => x.ebookId === '55')!;
      expect(e.flags).toContain('violence');
      expect(effectiveStatus(e, NOW).status).toBe('approved');
    });
    it('Grimm (2591) is not approved: translator edition unverified', () => {
      const e = GUTENBERG_ALLOWLIST.find((x) => x.ebookId === '2591')!;
      expect(['needs-review', 'excluded']).toContain(e.status);
      expect(e.statusReason).toMatch(/unverified|translator|edition/i);
    });
    it('has about ten entries, with at least one of each outcome', () => {
      expect(GUTENBERG_ALLOWLIST.length).toBeGreaterThanOrEqual(9);
      const s = GUTENBERG_ALLOWLIST.map((e) => effectiveStatus(e, NOW).status);
      expect(s).toContain('approved');
      expect(s).toContain('needs-editorial-retell');
      expect(s).toContain('needs-review');
      expect(s).toContain('excluded');
    });
  });
});
