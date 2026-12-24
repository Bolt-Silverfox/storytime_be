import * as fs from 'fs';
import * as path from 'path';
import { processGutenbergText, GUTENBERG_REFERENCE } from './gutenberg-text';
import { AllowListEntry } from './allowlist.types';

const fx = (n: string) =>
  fs.readFileSync(path.resolve('test/fixtures/gutenberg', n));

const entry = (over: Partial<AllowListEntry> = {}): AllowListEntry => ({
  ebookId: '90001',
  title: 'The Little Lantern Fox',
  authorName: 'Ada Example',
  translator: { name: 'Bram Sample', deathYear: 1900 },
  firstPublished: 1890,
  status: 'approved',
  flags: [],
  ageMin: 4,
  ageMax: 7,
  categories: [],
  themes: [],
  description: 'A fox borrows a light.',
  expect: { title: 'Lantern Fox', author: 'Example' },
  pdJustification: 'invented',
  idVerified: true,
  ...over,
});

describe('processGutenbergText', () => {
  it('strips header, footer, licence, transcriber and producer lines (BOM + CRLF file)', () => {
    const r = processGutenbergText(fx('90001-0.txt').toString('utf8'), entry());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.content).not.toMatch(GUTENBERG_REFERENCE);
    expect(r.content).not.toMatch(/pgdp|proofreading|Transcriber|eBook\s*#/i);
    expect(r.content).not.toContain('\r');
    expect(r.content).not.toContain('﻿');
    expect(r.content).toContain('Once upon a time a small fox lived');
    expect(r.content).toContain('The fox was very surprised.');
    expect(r.content).not.toContain('_');
    expect(r.content).not.toMatch(/END OF|licen[cs]e/i);
    expect(r.wordCount).toBeGreaterThan(50);
    expect(r.notes.join(' ')).not.toMatch(GUTENBERG_REFERENCE);
  });

  it('handles the older START marker without spaces, illustration markers, producer lines', () => {
    const r = processGutenbergText(
      fx('90002.txt').toString('utf8'),
      entry({
        ebookId: '90002',
        expect: { title: 'Moon Spoon', author: 'Invented' },
        translator: undefined,
        illustrator: 'Dot Drawn',
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.content).not.toMatch(GUTENBERG_REFERENCE);
    expect(r.content).not.toMatch(/Illustration|E-text|90002/);
    expect(r.content).toContain('A spoon fell from the moon');
    expect(r.content).not.toMatch(/\n{3,}/);
  });

  it('joins hard-wrapped lines into paragraphs separated by one blank line', () => {
    const r = processGutenbergText(fx('90001-0.txt').toString('utf8'), entry());
    if (!r.ok) throw new Error('expected ok');
    const paras = r.content.split('\n\n');
    expect(paras.every((p) => !p.includes('\n'))).toBe(true);
    expect(paras.length).toBeGreaterThanOrEqual(4);
  });

  it('fails closed to needs-review when there is no start marker', () => {
    const r = processGutenbergText(fx('90004-0.txt').toString('utf8'), entry());
    expect(r).toEqual({ ok: false, reason: 'no-start-marker' });
  });

  it('flags a header that does not match the allow-list expectation', () => {
    const r = processGutenbergText(fx('90005-0.txt').toString('utf8'), entry());
    expect(r).toMatchObject({ ok: false, reason: 'header-mismatch' });
  });

  it('flags an unlisted translator in the header', () => {
    const r = processGutenbergText(
      fx('90001-0.txt').toString('utf8'),
      entry({ translator: undefined }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'unlisted-translator' });
  });

  it('fails closed (not a silent drop) when a story paragraph mentions the source', () => {
    const r = processGutenbergText(
      fx('90006-0.txt').toString('utf8'),
      entry({
        ebookId: '90006',
        translator: undefined,
        expect: { title: 'Sneaky', author: 'Example' },
      }),
    );
    expect(r).toEqual({ ok: false, reason: 'residual-reference' });
  });

  it('routes every injected source reference in a story paragraph to review', () => {
    const base = fx('90001-0.txt').toString('utf8');
    const injections = [
      'Project Gutenberg',
      'PROJECT GUTENBERG-tm',
      'gutenberg.org/ebooks/1',
      'www.gutenberg.net',
      'Project\nGutenberg',
      'Distributed Proofreading Team',
      '[eBook #12345]',
    ];
    for (const inj of injections) {
      const injected = base.replace(
        'CHAPTER II. THE LANTERN',
        `CHAPTER II. THE LANTERN\n\nA stray line: ${inj} appears here.\n`,
      );
      expect(injected).not.toBe(base);
      expect(processGutenbergText(injected, entry())).toEqual({
        ok: false,
        reason: 'residual-reference',
      });
    }
  });
});

const wrap = (body: string, head = 'Title: Lantern Fox\nAuthor: Ada Example') =>
  `${head}\n\n*** START OF THE PROJECT GUTENBERG EBOOK X ***\n\n${body}\n\n*** END OF THE PROJECT GUTENBERG EBOOK X ***\n`;
const plain = (e: Partial<AllowListEntry> = {}) =>
  entry({
    translator: undefined,
    expect: { title: 'Lantern Fox', author: 'Example' },
    ...e,
  });
const STORY = 'A small fox found a lantern in the wood and carried it home.';

const GROWTH_FACTOR = 8;
const MAX_GROWTH_RATIO = 32;
const TIMING_RUNS = 5;
const MIN_DENOMINATOR_MS = 1;
const cpuMsOf = (text: string, e: AllowListEntry): number => {
  const before = process.cpuUsage();
  processGutenbergText(text, e);
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
};
const medianCpuMs = (text: string, e: AllowListEntry): number => {
  const samples = Array.from({ length: TIMING_RUNS }, () => cpuMsOf(text, e));
  samples.sort((a, b) => a - b);
  return samples[Math.floor(TIMING_RUNS / 2)];
};
const growthRatio = (
  make: (n: number) => string,
  n: number,
  e: AllowListEntry = plain(),
): number => {
  const small = make(n);
  const large = make(n * GROWTH_FACTOR);
  cpuMsOf(small, e);
  cpuMsOf(large, e);
  const smallMs = Math.max(medianCpuMs(small, e), MIN_DENOMINATOR_MS);
  return medianCpuMs(large, e) / smallMs;
};

describe('processGutenbergText hardening', () => {
  it.each([
    [
      'multi-paragraph bracketed transcriber note',
      "[Transcriber's Note: spelling kept.\n\nThe list of volunteers follows here.\n\nMore about the edition.]",
    ],
    ['This etext was produced by', 'This etext was produced by A. Person.'],
    ['Etext number line', 'Etext #14838\n'],
    ['Distributed Proofreaders', 'Produced by Distributed Proofreaders Canada'],
    ['Internet Archive', 'Digitized by the Internet Archive in 2008.'],
  ])('drops boilerplate: %s', (_n, junk) => {
    const r = processGutenbergText(wrap(`${junk}\n\n${STORY}`), plain());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.content).toBe(STORY);
  });

  it('an ebook number inside a story sentence fails closed instead of deleting words', () => {
    const r = processGutenbergText(
      wrap(`${STORY} We read (Etext #14838) twice.`),
      plain(),
    );
    expect(r).toEqual({ ok: false, reason: 'residual-reference' });
  });

  it.each([
    ['soft hyphen', 'Guten\u00adberg'],
    ['line-break hyphen', 'Guten-\nberg'],
    ['spaced letters', 'G u t e n b e r g'],
    ['full-width', '\uff27utenberg'],
    ['Cyrillic e', 'Gut\u0435nberg'],
    ['Cyrillic o in Project', 'Pr\u043eject Gutenberg'],
    ['zero-width', 'Guten\u200bberg'],
    ['umlaut (combining mark)', 'G\u00fctenberg'],
    ['combining diaeresis', 'Gu\u0308tenberg'],
    ['Cyrillic Ge U+050C', '\u050cutenberg'],
    ['Greek beta', 'Gutenberg'.replace('b', '\u03b2')],
    ['small-cap G U+0262', '\u0262utenberg'],
    ['small-cap U U+1D1C', 'G\u1d1ctenberg'],
    ['Michael Hart mid story', 'Michael Hart'],
  ])('fails closed on an obfuscated mention inside story text: %s', (_n, v) => {
    const r = processGutenbergText(
      wrap(`She read about ${v} in a book.\n\n${STORY}`),
      plain(),
    );
    expect(r).toEqual({ ok: false, reason: 'residual-reference' });
  });

  it('does not drop a story paragraph just because it is near the source name: fails closed instead', () => {
    const r = processGutenbergText(
      wrap(`The fox met Gutenberg the owl.\n\n${STORY}`),
      plain(),
    );
    expect(r.ok).toBe(false);
  });

  it('obfuscated boilerplate (start pattern) is still dropped cleanly', () => {
    const r = processGutenbergText(
      wrap(
        `Produced by Jane at the Online Distributed Proofreading Team\n\n${STORY}`,
      ),
      plain(),
    );
    expect(r).toMatchObject({ ok: true, content: STORY });
  });

  describe('START/END markers are strict', () => {
    const body = `${STORY}\n`;
    it('ignores a marker that is not at the start of a line', () => {
      const t = `Title: Lantern Fox\nAuthor: Ada Example\n\nsee *** START OF THE PROJECT GUTENBERG EBOOK X ***\n\n${body}\n*** END OF THE PROJECT GUTENBERG EBOOK X ***`;
      expect(processGutenbergText(t, plain())).toEqual({
        ok: false,
        reason: 'no-start-marker',
      });
    });
    it('requires three asterisks and the words', () => {
      for (const m of [
        '** START OF THE PROJECT GUTENBERG EBOOK X **',
        'START OF THE PROJECT GUTENBERG EBOOK X',
        '*** START OF PROJECT GUTENBERG EBOOK X ***',
        '*** BEGIN OF THE PROJECT GUTENBERG EBOOK X ***',
      ]) {
        const t = `Title: Lantern Fox\nAuthor: Ada Example\n\n${m}\n\n${body}\n*** END OF THE PROJECT GUTENBERG EBOOK X ***`;
        expect(processGutenbergText(t, plain())).toEqual({
          ok: false,
          reason: 'no-start-marker',
        });
      }
    });
    it('requires an END marker at line start', () => {
      const t = `Title: Lantern Fox\nAuthor: Ada Example\n\n*** START OF THE PROJECT GUTENBERG EBOOK X ***\n\n${body}\nx *** END OF THE PROJECT GUTENBERG EBOOK X ***`;
      expect(processGutenbergText(t, plain())).toEqual({
        ok: false,
        reason: 'no-end-marker',
      });
    });
    it('accepts THIS and mixed case', () => {
      const t = `Title: Lantern Fox\nAuthor: Ada Example\n\n*** start of this project gutenberg ebook x ***\n\n${body}\n*** end of this project gutenberg ebook x ***`;
      expect(processGutenbergText(t, plain())).toMatchObject({ ok: true });
    });
  });

  it('the final residual check is the safety net (a reference no strip rule knows)', () => {
    const r = processGutenbergText(
      wrap(`${STORY} Visit gutenberg.org today.`),
      plain(),
    );
    expect(r).toEqual({ ok: false, reason: 'residual-reference' });
  });

  it('unclosed [Illustration marker fails closed instead of dropping prose', () => {
    expect(
      processGutenbergText(
        wrap(`${STORY} [Illustration: a fox\n\nNext.`),
        plain(),
      ),
    ).toEqual({ ok: false, reason: 'illustration-unclosed' });
  });

  it.each([
    [
      'a multi-line caption',
      `${STORY}\n[Illustration: a fox\nin a hollow tree]`,
      STORY,
    ],
    [
      'an inline caption',
      `${STORY} [Illustration: a fox] Then it ran.`,
      `${STORY} Then it ran.`,
    ],
    [
      'a bare marker',
      `${STORY} [Illustration] Then it ran.`,
      `${STORY} Then it ran.`,
    ],
  ])('removes %s and keeps the prose around it', (_n, body, expected) => {
    expect(processGutenbergText(wrap(body), plain())).toEqual(
      expect.objectContaining({ ok: true, content: expected }),
    );
  });

  it('unbracketed multi-paragraph transcriber note fails closed', () => {
    const r = processGutenbergText(
      wrap(`Transcriber's Note:\n\nSome notes continue here.\n\n${STORY}`),
      plain(),
    );
    expect(r).toEqual({ ok: false, reason: 'transcriber-note-unbracketed' });
  });

  it('title-cases chapter headings without capitalising after apostrophes', () => {
    const r = processGutenbergText(
      wrap(`CHAPTER I. THE FOX'S LANTERN\n\n${STORY}`),
      plain(),
    );
    expect(r.ok && r.content.split('\n\n')[0]).toBe(
      "Chapter I. The Fox's Lantern",
    );
  });

  it('refuses oversized works (cap on words)', () => {
    const big = Array.from({ length: 30 }, () => STORY).join('\n\n');
    expect(processGutenbergText(wrap(big), plain(), { maxWords: 100 })).toEqual(
      {
        ok: false,
        reason: 'oversized',
      },
    );
    expect(
      processGutenbergText(wrap(big), plain(), { maxWords: 100000 }),
    ).toMatchObject({ ok: true });
  });

  describe('copyright signals in the header', () => {
    const head = (extra: string) =>
      `Title: Lantern Fox\nAuthor: Ada Example\n${extra}`;
    it.each([
      [
        'copyrighted eBook notice',
        'This is a COPYRIGHTED Project Gutenberg eBook.',
      ],
      ['copyright status line', 'Copyright Status: Copyrighted'],
      ['all rights reserved', 'Copyright 2001 Someone. All rights reserved.'],
      [
        'free-text translation credit',
        'Translated from the French by Living Person (2001)',
      ],
      ['plain translated by', 'Translated by Living Person'],
      ['contributor line', 'Contributor: Living Person'],
    ])('routes %s to review', (_n, line) => {
      expect(processGutenbergText(wrap(STORY, head(line)), plain())).toEqual({
        ok: false,
        reason: 'copyright-signal',
      });
    });

    it.each([
      ['an indented contributor line', '    Contributor: Living Person'],
      ['an indented copyright status line', '  Copyright Status: Copyrighted'],
      [
        'a full-width copyright status line',
        '\uff23\uff4f\uff50\uff59\uff52\uff49\uff47\uff48\uff54 Status: Copyrighted',
      ],
      [
        'a full-width all-rights-reserved line',
        '\uff21\uff2c\uff2c \uff32\uff29\uff27\uff28\uff34\uff33 \uff32\uff25\uff33\uff25\uff32\uff36\uff25\uff24',
      ],
      [
        'a full-width translation credit',
        '\uff34\uff52\uff41\uff4e\uff53\uff4c\uff41\uff54\uff45\uff44 by Living Person',
      ],
    ])('routes %s to review', (_n, line) => {
      expect(processGutenbergText(wrap(STORY, head(line)), plain())).toEqual({
        ok: false,
        reason: 'copyright-signal',
      });
    });

    it('routes a translator named in the Title line to review', () => {
      expect(
        processGutenbergText(
          wrap(
            STORY,
            'Title: Lantern Fox (translated by Living Person)\nAuthor: Ada Example',
          ),
          plain(),
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it('routes a translation credit naming someone other than the listed translator to review', () => {
      const e = entry({ expect: { title: 'Lantern Fox', author: 'Example' } });
      expect(
        processGutenbergText(
          wrap(
            STORY,
            head('Translator: Bram Sample\nTranslated by Living Person'),
          ),
          e,
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it('routes a translation credit split across lines to review', () => {
      expect(
        processGutenbergText(
          wrap(STORY, head('Translated\nby Jane Living')),
          plain(),
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it('routes a split credit naming someone other than the listed translator to review', () => {
      const e = entry({ expect: { title: 'Lantern Fox', author: 'Example' } });
      expect(
        processGutenbergText(
          wrap(
            STORY,
            head('Translator: Bram Sample\nTranslated\nby Living Person'),
          ),
          e,
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it('routes a split free-text credit to review even when it names the listed translator', () => {
      const e = entry({ expect: { title: 'Lantern Fox', author: 'Example' } });
      expect(
        processGutenbergText(
          wrap(
            STORY,
            head('Translator: Bram Sample\nTranslated\nby Bram Sample'),
          ),
          e,
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it.each([
      ['a Translation credit', 'Translation by Living Person'],
      ['a revised credit', 'Revised by Living Person'],
      ['an English version credit', 'English version by Living Person'],
    ])('routes %s to review', (_n, line) => {
      expect(processGutenbergText(wrap(STORY, head(line)), plain())).toEqual({
        ok: false,
        reason: 'copyright-signal',
      });
    });

    it.each([
      [
        'a second name after the listed translator',
        'Translated by Bram Sample and John Modern',
      ],
      [
        'the listed translator named elsewhere',
        'Translated by Living Person (with Bram Sample)',
      ],
      [
        'a name that only starts with the listed one',
        'Translated by Bram Samplewell',
      ],
      [
        'a split credit with extra names',
        'Translated\nby Bram Sample, John Modern',
      ],
    ])('routes %s to review', (_n, credit) => {
      const e = entry({ expect: { title: 'Lantern Fox', author: 'Example' } });
      expect(
        processGutenbergText(
          wrap(STORY, head(`Translator: Bram Sample\n${credit}`)),
          e,
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it('routes a credit to someone else to review even when the listed translator is named on the next line', () => {
      const e = entry({
        translator: { name: 'Lucy Crane', deathYear: 1900 },
        expect: { title: 'Lantern Fox', author: 'Example' },
      });
      expect(
        processGutenbergText(
          wrap(
            STORY,
            head(
              'Translator: Lucy Crane\nTranslated by Jim Modern\nLucy Crane',
            ),
          ),
          e,
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it('routes a free-text credit to review even when it names the listed translator', () => {
      const e = entry({ expect: { title: 'Lantern Fox', author: 'Example' } });
      expect(
        processGutenbergText(
          wrap(
            STORY,
            head('Translator: Bram Sample\nTranslated by Bram Sample'),
          ),
          e,
        ),
      ).toEqual({ ok: false, reason: 'copyright-signal' });
    });

    it('accepts an explicit not-copyrighted status line', () => {
      expect(
        processGutenbergText(
          wrap(
            STORY,
            head('Copyright Status: Not copyrighted in the United States.'),
          ),
          plain(),
        ),
      ).toMatchObject({ ok: true });
    });

    it('accepts a clean public-domain header', () => {
      expect(
        processGutenbergText(
          wrap(
            STORY,
            head(
              'Release date: March 3, 2010 [eBook #90001]\nLanguage: English',
            ),
          ),
          plain(),
        ),
      ).toMatchObject({ ok: true });
    });

    it('ignores signal words in the book body', () => {
      expect(
        processGutenbergText(
          wrap(
            'The tale was translated by an owl. All rights reserved for foxes.',
          ),
          plain(),
        ),
      ).toMatchObject({ ok: true });
    });
  });

  describe('contents and transcriber notes', () => {
    const contentOf = (body: string) => {
      const r = processGutenbergText(wrap(body), plain());
      return r.ok ? r.content : r;
    };
    const AMBIGUOUS = { ok: false, reason: 'table-of-contents-ambiguous' };
    const long = 'x'.repeat(120);

    it.each([
      ['CONTENTS'],
      ['CONTENTS.'],
      ['contents'],
      ['Contents:'],
      ['TABLE OF CONTENTS'],
      ['Table of Contents'],
      ['CONTENTS OF VOLUME I'],
      ['Contents: I. The Wood'],
      ['LIST OF ILLUSTRATIONS'],
      ['ILLUSTRATIONS'],
      ['INDEX'],
      ['INDEX ........ 3'],
      ['\uff23\uff2f\uff2e\uff34\uff25\uff2e\uff34\uff33'],
      ['    CONTENTS'],
      ['CONTENTS\nI. The Dark Wood\nII. The Lantern'],
      ['CONTENTS\n\nI. The Dark Wood\n\nII. The Lantern'],
      ['CONTENTS\nChapter I ........ 3\nChapter II ....... 9'],
      ['CONTENTS\nI.\u2014The Dark Wood\nII.\u2014The Lantern'],
      ['CONTENTS\n\nI. A\n\nII. B\n\nAppendix'],
      ['CONTENTS\n\nI. A\n\nII. B\n\nPart Two'],
      ['CONTENTS\n\nI. A\n\nII. B\n\nIII. ' + long],
      ['CONTENTS\n\nI. The Hill\n\nChapter II. Home'],
      ['CONTENTS\n\nIIII. The River'],
      [
        'CONTENTS\n\n1. The owl and the pussy-cat went to sea\n\n2. In a beautiful pea-green boat',
      ],
      ['CONTENTS\n1. Spring\n2. Summer\n\n3. Autumn came and the fox slept.'],
      ['CONTENTS\n\n3. Autumn came and the fox slept.'],
    ])(
      'a contents-like heading is ambiguous, never silently shortened: %j',
      (body) => {
        expect(contentOf(`${body}\n\n${STORY}`)).toEqual(AMBIGUOUS);
      },
    );

    it.each([
      ['CONTENTS     PAGE'],
      ['CONTENTS 3'],
      ['CONTENTS ..... vii'],
      ['CONTENTS\u2014'],
      ['CONTENTS;'],
      ['LIST OF PLATES'],
      ['LIST OF FULL-PAGE ILLUSTRATIONS'],
      ['ILLUSTRATIONS IN COLOUR'],
      ['LIST OF COLOURED PLATES'],
      ['INDEX TO FIRST LINES'],
      ['CONTENTS OF THE FIRST VOLUME'],
      ['CONTENTS OF\nVOLUME I.'],
      ['CONTENT'],
      ['LIST OF ILLUSTRATION'],
      ['C O N T E N T S'],
      ['CONTE\u0301NTS'],
      ['\u0421ONTENTS'],
      ['Index of Names'],
      ['Contents: ' + 'x'.repeat(95)],
    ])('a common heading form is ambiguous, not stored: %j', (heading) => {
      expect(
        contentOf(
          `${heading}\n\nI. The Dark Wood\nII. The Lantern\n\n${STORY}`,
        ),
      ).toEqual(AMBIGUOUS);
    });

    it.each(['THE INDEX FINGER POINTED', 'THE CONTENTS OF THE BOX'])(
      'routes an all-capitals leading line that only resembles a heading to review: %s',
      (line) => {
        expect(
          processGutenbergText(wrap(`${line}\n\n${STORY}`), plain()),
        ).toEqual({ ok: false, reason: 'title-page-ambiguous' });
      },
    );

    it.each([
      'CHAPTER III. THE INDEX',
      'Index fingers pointed at the moon.',
      'INDEX OF ' + 'a very long line of ordinary story words '.repeat(3),
    ])('keeps a story line that only resembles a heading: %s', (line) => {
      const r = processGutenbergText(wrap(`${line}\n\n${STORY}`), plain());
      expect(r.ok).toBe(true);
    });

    it.each([
      ['contents.'],
      ['contents: a key to the map'],
      ['index of the great atlas'],
      ['index:'],
    ])('hard-wrapped prose with a line starting %j fails closed', (line) => {
      expect(
        contentOf(`The fox looked at the\n${line}\nand went home.\n\n${STORY}`),
      ).toEqual(AMBIGUOUS);
    });

    it('is ambiguous even when the heading comes mid-paragraph or last', () => {
      expect(contentOf(`${STORY}\nCONTENTS\nI. A`)).toEqual(AMBIGUOUS);
      expect(contentOf(`${STORY}\n\nCONTENTS`)).toEqual(AMBIGUOUS);
    });

    it('drops nothing and sets no contents note when ambiguous', () => {
      const r = processGutenbergText(
        wrap(`CONTENTS\n\nI. A\n\n${STORY}`),
        plain(),
      );
      expect(r).toEqual(AMBIGUOUS);
    });

    it.each([
      'Contents of the basket spilled across the floor.',
      '"Contents under pressure," she said.',
      'She checked the contents of her pocket, then the index finger of her glove.',
      'The table of contents was a mystery to the fox, who could not read.',
    ])('keeps prose that merely mentions the word: %s', (sentence) => {
      const r = processGutenbergText(wrap(`${sentence}\n\n${STORY}`), plain());
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.content).toContain(sentence.replace(/\s+/g, ' '));
      expect(r.notes.join(' ')).not.toMatch(/contents/);
    });

    it('keeps numbered stanza paragraphs after story text when there is no contents heading', () => {
      const body = `${STORY}\n\nI.\n\nII.\n\n${STORY}`;
      expect(contentOf(body)).toContain('II.');
    });

    it('routes a leading numeral paragraph to review', () => {
      expect(contentOf(`I.\n\nII.\n\n${STORY}`)).toEqual({
        ok: false,
        reason: 'title-page-ambiguous',
      });
    });

    it('a work with a contents block goes to needs-review (fixture 90001 with its original block)', () => {
      const text = fx('90001-0.txt')
        .toString('utf8')
        .replace(
          'CHAPTER I.',
          'CONTENTS\n\n  I. The Dark Wood\n  II. The Lantern\n\nCHAPTER I.',
        );
      expect(processGutenbergText(text, entry())).toEqual(AMBIGUOUS);
    });

    it('drops a leading producer line and trailing edition lines but not mid-body paragraphs', () => {
      expect(
        contentOf(
          `Produced by Jane Doe.\n\n${STORY}\n\nUpdated editions will replace the previous one.\n\nOnline Distributed Proofreading Team`,
        ),
      ).toBe(STORY);
      for (const line of [
        'Prepared by the cook, the soup was hot and the fox ate it all up.',
        'Produced by the mill, the flour was fine.',
        'Converted from the old tongue, the song was sweet.',
        'This file was a gift, said the fox.',
      ]) {
        expect(
          contentOf(`${STORY}\n\n${line}\n\nCHAPTER II. HOME\n\n${STORY}`),
        ).toEqual({ ok: false, reason: 'boilerplate-mid-body' });
      }
    });

    it.each([
      'Prepared by the cook, the soup was hot and the fox ate it all.',
      'Transcribed by a monk long ago, the book was old and brown.',
      'Prepared by the cook at the library.',
    ])(
      'a story-like line that opens like a credit is never dropped: %s',
      (line) => {
        expect(contentOf(`${STORY}\n\n${line}`)).toEqual({
          ok: false,
          reason: 'boilerplate-mid-body',
        });
        expect(contentOf(`${line}\n\nCHAPTER I. HOME\n\n${STORY}`)).toEqual({
          ok: false,
          reason: 'boilerplate-ambiguous',
        });
      },
    );

    it.each([
      'Michael Hart lived in a little house by the sea and loved the fox.',
      'Michael Hart was a poor fisherman.',
      'MICHAEL HART AND THE FOX',
      'Updated editions of the book were sold at the market, and the fox bought one.',
      'Project Gutenberg Street was where the fox lived.',
      "Online distributed the fox's letters to every house.",
      'This file was a gift, said the fox.',
      'Prepared by the cook at the pg diner.',
      'Prepared by the cook, who liked the @ sign.',
    ])(
      'a story line that opens like boilerplate fails closed at both ends: %s',
      (line) => {
        expect(contentOf(`${line}\n\nCHAPTER I. HOME\n\n${STORY}`)).toEqual({
          ok: false,
          reason: 'boilerplate-ambiguous',
        });
        expect(contentOf(`${STORY}\n\n${line}`)).toEqual({
          ok: false,
          reason: 'boilerplate-mid-body',
        });
      },
    );

    it('a long paragraph is never dropped on a producer token alone', () => {
      const line = `Prepared by the cook, who read an e-book aloud. ${'The soup was hot and the fox ate it all up. '.repeat(6)}`;
      expect(contentOf(`${STORY}\n\n${line}`)).toEqual({
        ok: false,
        reason: 'boilerplate-mid-body',
      });
    });

    it('keeps a line that only looks like the This ebook opener', () => {
      const line = 'This ebook-reading owl hooted at the moon.';
      expect(contentOf(`${STORY}\n\n${line}`)).toBe(`${STORY}\n\n${line}`);
    });

    it.each([
      'Updated editions will replace the previous one--the old editions will be renamed.',
      'Online Distributed Proofreading Team',
      'Distributed Proofreaders Canada',
      'Etext #14838',
    ])('a real boilerplate line is still dropped at both ends: %s', (line) => {
      expect(contentOf(`${line}\n\n${STORY}`)).toBe(STORY);
      expect(contentOf(`${STORY}\n\n${line}`)).toBe(STORY);
    });

    it.each([
      'Produced by David Widger',
      'Produced by Sue Asscher, John Hamm and Al Haines.',
      'Transcribed from the 1894 Macmillan edition by David Price, email ccx074@pglaf.org',
      'This file was produced from images generously made available by the Internet Archive.',
      'E-text prepared by Some Volunteers',
      'Transcribed from the 1894 edition by David Price, email dprice@example.org',
    ])('a positive producer credit is dropped: %s', (line) => {
      expect(contentOf(`${line}\n\n${STORY}`)).toBe(STORY);
      expect(contentOf(`${STORY}\n\n${line}`)).toBe(STORY);
    });

    it.each([
      ["[Transcriber's Note: spelling kept.]\nThe fox found the box [sic]."],
      [
        "[Transcriber's Note: spelling kept.]\nThe fox ran home to the den.\n[Illustration]",
      ],
      ["[Transcriber's Note: x.]] The badger dug a hole."],
      ["[Transcriber's Note: x.\n\nThe badger dug a hole]]"],
    ])(
      'note text with story text after a closing bracket fails closed: %s',
      (note) => {
        expect(contentOf(`${STORY}\n\n${note}\n\n${STORY}`)).toEqual({
          ok: false,
          reason: 'transcriber-note-unclosed',
        });
      },
    );

    it('an open note whose first paragraph ends in ] fails closed', () => {
      expect(
        contentOf(
          `${STORY}\n\n[Transcriber's Note: the word [sic on page 3.]\n\nThe badger dug a deep hole by the river.\n\nThe owl said it was late]\n\n${STORY}`,
        ),
      ).toEqual({ ok: false, reason: 'transcriber-note-unclosed' });
    });

    it('a note may span at most three paragraphs', () => {
      const note = (n: number) =>
        [
          "[Transcriber's Note: one",
          ...Array.from({ length: n - 2 }, (_v, i) => `middle ${i}`),
          'end.]',
        ].join('\n\n');
      expect(contentOf(`${STORY}\n\n${note(3)}\n\n${STORY}`)).toBe(
        `${STORY}\n\n${STORY}`,
      );
      expect(contentOf(`${STORY}\n\n${note(4)}\n\n${STORY}`)).toEqual({
        ok: false,
        reason: 'transcriber-note-unclosed',
      });
    });

    it.each([
      ['T A B L E  O F  C O N T E N T S'],
      ['I N D E X'],
      ['L I S T  O F  P L A T E S'],
      ['P L A T E S'],
    ])('a spaced-letter heading is ambiguous: %j', (heading) => {
      expect(
        contentOf(
          `${heading}\n\nI. The Dark Wood\nII. The Lantern\n\n${STORY}`,
        ),
      ).toEqual(AMBIGUOUS);
    });

    it.each([
      'Contents did not matter to the fox.',
      'Contents did',
      'Index mild',
      'Contents vivid',
      'Index mild and vivid were the words.',
    ])(
      'prose after the word Contents or Index with a roman-looking word is kept: %s',
      (line) => {
        expect(
          processGutenbergText(wrap(`${line}\n\n${STORY}`), plain()).ok,
        ).toBe(true);
      },
    );

    it.each([
      ["[Transcriber's Note: the word [sic on page 3 is as printed.]"],
      ["[Transcriber's Note: spelling is as printed."],
    ])('an unclosed transcriber note fails closed: %s', (note) => {
      expect(
        contentOf(`${STORY}\n\n${note}\n\nCHAPTER II. HOME\n\n${STORY}`),
      ).toEqual({ ok: false, reason: 'transcriber-note-unclosed' });
      expect(contentOf(`${STORY}\n\n${note}\n\n${STORY}`)).toEqual({
        ok: false,
        reason: 'transcriber-note-unclosed',
      });
    });

    it('a chapter heading inside an open note fails closed even if a later ] would balance it', () => {
      expect(
        contentOf(
          `${STORY}\n\n[Transcriber's Note: spelling.\n\nCHAPTER II. HOME\n\nThe fox left.]\n\n${STORY}`,
        ),
      ).toEqual({ ok: false, reason: 'transcriber-note-unclosed' });
    });

    it.each([
      ["[Transcriber's Note: a\n\nThe fox said ] and left."],
      ["[Transcriber's Note: x] The fox ran home."],
    ])(
      'a note that closes before the paragraph ends fails closed: %s',
      (note) => {
        expect(contentOf(`${STORY}\n\n${note}\n\n${STORY}`)).toEqual({
          ok: false,
          reason: 'transcriber-note-unclosed',
        });
      },
    );

    it('keeps balanced notes, including [sic] and multi-paragraph ones', () => {
      expect(
        contentOf(
          `${STORY}\n\n[Transcriber's Note: the word [sic] on page 3 is as printed.]\n\nCHAPTER II. HOME\n\n${STORY}`,
        ),
      ).toBe(`${STORY}\n\nChapter II. Home\n\n${STORY}`);
    });

    it.each([
      ['Contents      Page'],
      ['Contents vii'],
      ['Contents  ix'],
      ['Table of Contents   Page'],
      ['CONTENTS\u2014vii'],
      ['TABLE OF CONTENTS 5'],
      ['TABLE OF CONTENTS VOLUME I'],
      ['PLATES'],
      ['COLOURED PLATES'],
      ['COLORED PLATES'],
      ['\uff23\uff4f\uff4e\uff54\uff45\uff4e\uff54\uff53\uff1a I. The Wood'],
    ])(
      'a heading with a page label or odd spelling is ambiguous: %j',
      (heading) => {
        expect(
          contentOf(
            `${heading}\n\nI. The Dark Wood\nII. The Lantern\n\n${STORY}`,
          ),
        ).toEqual(AMBIGUOUS);
      },
    );

    it.each([
      'Contents\u2014I said, and the fox smiled.',
      'Contents 3 jars of jam.',
    ])('keeps prose that starts with the word Contents: %s', (line) => {
      expect(
        processGutenbergText(wrap(`${line}\n\n${STORY}`), plain()).ok,
      ).toBe(true);
    });

    it.each([
      "Transcriber's Note: spelling kept as printed.\n\nMore about the edition.",
      "Transcriber's Notes\n\nMore about the edition.",
      'TRANSCRIBER NOTE: Page numbers removed.',
    ])('an unbracketed transcriber note fails closed: %s', (note) => {
      expect(contentOf(`${note}\n\n${STORY}`)).toEqual({
        ok: false,
        reason: 'transcriber-note-unbracketed',
      });
    });
  });

  describe('performance (linear scaling, no quadratic regex)', () => {
    beforeAll(() => {
      cpuMsOf(wrap('word\n'.repeat(60_000)), plain());
    });

    it('a header of repeated listed-translator credits is reviewed in linear time', () => {
      const make = (n: number) =>
        wrap(
          STORY,
          `Title: Lantern Fox\nAuthor: Ada Example\nTranslator: Lucy Crane\n${'Translated by Lucy Crane\n'.repeat(n)}`,
        );
      const e = entry({
        translator: { name: 'Lucy Crane', deathYear: 1900 },
        expect: {
          title: 'Lantern Fox',
          author: 'Example',
          translator: 'Lucy Crane',
        },
      });
      expect(processGutenbergText(make(10), e)).toEqual({
        ok: false,
        reason: 'copyright-signal',
      });
      expect(growthRatio(make, 5_000, e)).toBeLessThan(MAX_GROWTH_RATIO);
    }, 120_000);

    it.each([
      [
        'spaces in a paragraph',
        1_500_000,
        (n: number) => wrap(`a${' '.repeat(n)}b`),
      ],
      [
        'spaces then newline then spaces',
        900_000,
        (n: number) => wrap(`a${' '.repeat(n)}\n${' '.repeat(n)}b`),
      ],
      [
        'eBook followed by spaces',
        1_500_000,
        (n: number) => wrap(`eBook${' '.repeat(n)}x`),
      ],
      [
        'many unclosed illustration markers',
        1_500_000,
        (n: number) => wrap('[Illustration '.repeat(n / 14)),
      ],
      ['many newlines', 300_000, (n: number) => wrap(`a${'\n'.repeat(n)}b`)],
      ['many underscores', 450_000, (n: number) => wrap('_a '.repeat(n / 3))],
      ['many opening brackets', 300_000, (n: number) => wrap('['.repeat(n))],
      [
        'hyphen-ended lines',
        400_000,
        (n: number) => wrap('abcd-\n'.repeat(n / 5)),
      ],
      [
        'hyphen-ended lines then letters',
        250_000,
        (n: number) => wrap('ab-\ncd\n'.repeat(n / 6)),
      ],
      [
        'lines mentioning an index in one paragraph',
        300_000,
        (n: number) => wrap('the index finger\n' + 'word\n'.repeat(n / 5)),
      ],
      [
        'plain lines in one paragraph',
        300_000,
        (n: number) => wrap('word\n'.repeat(n / 5)),
      ],
      [
        'all-caps lines in one paragraph',
        300_000,
        (n: number) => wrap('CODE\n'.repeat(n / 5)),
      ],
      [
        'curly-quoted lines in one paragraph',
        300_000,
        (n: number) => wrap('\u201cword\u201d\n'.repeat(n / 8)),
      ],
      [
        'many heading lines in one paragraph',
        300_000,
        (n: number) => wrap('CHAPTER I.\n'.repeat(n / 11)),
      ],
      [
        'many headings glued to prose',
        300_000,
        (n: number) => wrap('CHAPTER I.\nword\n\n'.repeat(n / 17)),
      ],
      [
        'many one-line paragraphs',
        200_000,
        (n: number) => wrap('word\n\n'.repeat(n / 6)),
      ],
    ])(
      '%s: 8x input costs under 32x',
      (_n, size, make) => {
        expect(growthRatio(make, size)).toBeLessThan(MAX_GROWTH_RATIO);
      },
      120_000,
    );
  });
});

describe('processGutenbergText chapter headings', () => {
  const content = (body: string) => {
    const r = processGutenbergText(wrap(body), plain());
    return r.ok ? r.content : r;
  };

  it('splits a heading off and keeps prose glued to it verbatim', () => {
    expect(
      content(`CHAPTER I.\nOnce upon a TIME the Fox walked.\n\n${STORY}`),
    ).toBe(`Chapter I.\n\nOnce upon a TIME the Fox walked.\n\n${STORY}`);
  });

  it('keeps prose after a titled heading verbatim', () => {
    expect(content(`CHAPTER II. THE LANTERN\nShe said HELLO to Fox.`)).toBe(
      'Chapter II. The Lantern\n\nShe said HELLO to Fox.',
    );
  });

  it('still processes the prose that follows a heading', () => {
    expect(content(`CHAPTER I.\n${STORY} [Illustration]`)).toBe(
      `Chapter I.\n\n${STORY}`,
    );
  });

  it.each([
    ['story words that look like a numeral', 'Part civil and part military.'],
    ['a mixed-case heading', 'Chapter I. The Hill'],
    ['a lower-case numeral', 'chapter iv'],
  ])('routes %s to review', (_n, line) => {
    expect(content(`${line}\n\n${STORY}`)).toEqual({
      ok: false,
      reason: 'heading-ambiguous',
    });
  });
});

describe('processGutenbergText title page line', () => {
  const curated = plain({ title: 'The Fox and the Lantern' });
  const content = (body: string) => {
    const r = processGutenbergText(wrap(body), curated);
    return r.ok ? r.content : r;
  };

  it('drops a paragraph equal to the source header title even when the curated title differs', () => {
    expect(content(`LANTERN FOX\n\n${STORY}`)).toBe(STORY);
  });

  it('drops only the first paragraph equal to the title, keeping a later refrain', () => {
    expect(content(`Lantern Fox\n\n${STORY}\n\nLantern Fox\n\n${STORY}`)).toBe(
      `${STORY}\n\nLantern Fox\n\n${STORY}`,
    );
  });

  it.each([
    ['directly', 'Lantern Fox\n\nLantern Fox'],
    [
      'by an illustration-only paragraph',
      'Lantern Fox\n\n[Illustration]\n\nLantern Fox',
    ],
  ])('drops a repeated title only once when separated %s', (_n, titles) => {
    expect(content(`${titles}\n\n${STORY}`)).toBe(`Lantern Fox\n\n${STORY}`);
  });

  it.each([
    ['repeated title lines', 'Lantern  Fox\n\nLANTERN FOX'],
    ['a single title line', 'Lantern Fox'],
    [
      'title lines around an illustration',
      'Lantern Fox\n\n[Illustration]\n\nLantern Fox',
    ],
  ])('a body made only of %s is empty after cleaning', (_n, body) => {
    expect(content(body)).toEqual({ ok: false, reason: 'empty-after-clean' });
  });

  it('keeps a paragraph that only contains the source title', () => {
    expect(content(`Lantern Fox and the wood.\n\n${STORY}`)).toBe(
      `Lantern Fox and the wood.\n\n${STORY}`,
    );
  });
});

describe('processGutenbergText title page residue', () => {
  const run = (body: string) => processGutenbergText(wrap(body), plain());
  const STORY_WORDS = STORY.split(' ').length;
  const AMBIGUOUS = { ok: false, reason: 'title-page-ambiguous' };

  it.each([
    [
      'a byline paragraph after the title',
      `Lantern Fox\n\nBy Ada Example\n\n${STORY}`,
    ],
    [
      'a lower-case byline with a full stop',
      `Lantern Fox\n\nby ada example.\n\n${STORY}`,
    ],
    ['a byline with no title paragraph', `BY ADA EXAMPLE\n\n${STORY}`],
    [
      'a byline around an illustration',
      `Lantern Fox\n\n[Illustration]\n\nBy Ada Example\n\n${STORY}`,
    ],
  ])('drops %s from content and word count', (_n, body) => {
    const r = run(body);
    if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
    expect(r.content).toBe(STORY);
    expect(r.wordCount).toBe(STORY_WORDS);
  });

  it.each([
    ['James Matthew Barrie', 'J. M. Barrie (James Matthew)', 'Barrie'],
    ['Selma Lagerlof', 'Selma Lagerl\u00f6f', 'Lagerl\u00f6f'],
    ['Aesop', '\u00c6sop', '\u00c6sop'],
  ])('drops a byline "By %s" for header author %s', (named, header, key) => {
    const r = processGutenbergText(
      wrap(
        `Lantern Fox\n\nBy ${named}\n\n${STORY}`,
        `Title: Lantern Fox\nAuthor: ${header}`,
      ),
      plain({ expect: { title: 'Lantern Fox', author: key } }),
    );
    expect(r).toMatchObject({ ok: true, content: STORY });
  });

  it('does not drop a byline that names only part of the header author', () => {
    expect(run(`Lantern Fox\n\nBy Ada!\n\n${STORY}`)).toEqual(AMBIGUOUS);
  });

  it.each([
    ['Illustrated by Dot Drawn'],
    ['With Illustrations'],
    ['Being the Adventures of a Fox'],
    ['Translated by Bram Sample'],
    ['Edited by Dot Drawn'],
    ['Retold by Dot Drawn'],
    ['Adapted by Dot Drawn'],
    ["Or, The Fox's Lantern"],
    ['A Story for Children.'],
    ['A tale for the little ones.'],
    ['INTRODUCTION BY DOT DRAWN'],
    ['BOOK OF THE FOX AND THE LANTERN'],
    ['PART OF THE LANTERN SERIES'],
    ['ACT OF KINDNESS'],
    ['SCENE FROM THE WOODS'],
    ['MDCCC'],
    ['A TALE FOR CHILDREN.'],
    ['By Dot Drawn'],
    ['By Ada Example and Dot Drawn'],
    ['Written and illustrated by Dot Drawn'],
    ['Illustrations by Dot Drawn'],
    ['Pictures by Dot Drawn'],
    ['With Pictures by Dot Drawn'],
    ['Translated from the French by Bram Sample'],
    ['Told by Dot Drawn'],
    ['By Charles de Coster'],
    ['By Hans van Dijk'],
    ["By Madame d'Aulnoy"],
    ['INTRODUCTION'],
    ['CHAPTER ONE'],
    ['STAVE THE FIRST'],
    ['PREFACE'],
    ['PROLOGUE'],
    ['FOREWORD'],
    ['I.'],
  ])('routes the leading line "%s" to review', (line) => {
    expect(run(`Lantern Fox\n\n${line}\n\n${STORY}`)).toEqual(AMBIGUOUS);
    expect(run(`${line}\n\n${STORY}`)).toEqual(AMBIGUOUS);
  });

  it.each([
    ['a byline in the title paragraph', 'LANTERN FOX\nBy Ada Example'],
    ['a subtitle in the title paragraph', 'LANTERN FOX\nA tale for children'],
    ['a wrapped title and byline', 'THE TALE OF\nLANTERN FOX\nBY ADA EXAMPLE'],
    [
      'a byline line after prose-looking text',
      'Once there was a fox\nBy Dot Drawn',
    ],
  ])('routes %s in one paragraph to review', (_n, para) => {
    expect(run(`${para}\n\n${STORY}`)).toEqual(AMBIGUOUS);
  });

  it.each([
    ['a full sentence', STORY],
    ['a mixed-case chapter heading', 'Chapter One'],
    ['a poem line', 'Twinkle, twinkle, little star'],
    ['a sentence without a full stop', 'The fox walked home'],
    [
      'a sentence starting "By the"',
      'By the light of the moon the fox walked home.',
    ],
    [
      'a long sentence starting "By the"',
      'By the river there lived an old miller and his wife and their three sons.',
    ],
    ['a sentence starting "By and by"', 'By and by the wolf came.'],
    ['a sentence starting "By night"', 'By night the fox hunted.'],
    [
      'a sentence starting "By Moonlight,"',
      'By Moonlight, the fox walked home.',
    ],
    [
      'a wrapped sentence starting "By the"',
      'By the river there lived\nan old miller.',
    ],
    [
      'a wrapped line starting "by"',
      'The old miller lived\nby the river with his wife.',
    ],
    ['a wrapped line starting "being"', 'The fox was\nbeing chased by hounds.'],
    ['a subtitle outside the credit patterns', 'A Fairy Story'],
    ['a subtitle outside the credit patterns', 'A Christmas Story'],
    ['a subtitle outside the credit patterns', 'The Story of a Doll'],
  ])('keeps %s after the title', (_n, opening) => {
    const r = run(`Lantern Fox\n\n${opening}\n\n${STORY}`);
    if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
    expect(r.content).toBe(`${opening.replace(/\n/g, ' ')}\n\n${STORY}`);
  });

  it('does not treat a byline after story text as title page residue', () => {
    const r = run(`${STORY}\n\nBy Ada Example\n\n${STORY}`);
    expect(r).toMatchObject({
      ok: true,
      content: `${STORY}\n\nBy Ada Example\n\n${STORY}`,
    });
  });
});

describe('processGutenbergText review findings', () => {
  const translated = () =>
    plain({
      translator: { name: 'Bram Sample', deathYear: 1900 },
      expect: {
        title: 'Lantern Fox',
        author: 'Example',
        translator: 'Bram Sample',
      },
    });
  const withHead = (extra: string) =>
    wrap(STORY, `Title: Lantern Fox\nAuthor: Ada Example\n${extra}`);

  it('does not delete story prose that only mentions an e-book after a credit opener', () => {
    const line = 'Prepared by the cook, who read an e-book aloud.';
    expect(processGutenbergText(wrap(`${line}\n\n${STORY}`), plain())).toEqual({
      ok: false,
      reason: 'boilerplate-ambiguous',
    });
    expect(processGutenbergText(wrap(`${STORY}\n\n${line}`), plain())).toEqual({
      ok: false,
      reason: 'boilerplate-mid-body',
    });
  });

  it('still drops a producer credit that names the proofreading team', () => {
    const r = processGutenbergText(
      wrap(
        `Produced by Jane Doe and the Online Distributed Proofreading Team\n\n${STORY}`,
      ),
      plain(),
    );
    expect(r).toMatchObject({ ok: true, content: STORY });
  });

  it('removes an illustration caption that contains nested brackets completely', () => {
    const r = processGutenbergText(
      wrap(`[Illustration: A fox [left] beside an owl.]\n\n${STORY}`),
      plain(),
    );
    expect(r).toMatchObject({ ok: true, content: STORY });
  });

  it('routes a translation credit continued after a comma and newline to review', () => {
    const r = processGutenbergText(
      withHead(
        'Translator: Bram Sample\nTranslated by Bram Sample,\nJohn Modern',
      ),
      translated(),
    );
    expect(r).toEqual({ ok: false, reason: 'copyright-signal' });
  });

  it('rejects a different header translator when the entry has no expect.translator', () => {
    const r = processGutenbergText(
      withHead('Translator: John Modern'),
      plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
    );
    expect(r).toEqual({ ok: false, reason: 'unlisted-translator' });
  });

  it('accepts the curated translator in the header when the entry has no expect.translator', () => {
    const r = processGutenbergText(
      withHead('Translator: Bram Sample'),
      plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
    );
    expect(r).toMatchObject({ ok: true });
  });

  it('routes extra names in the structured Translator field to review', () => {
    const r = processGutenbergText(
      withHead('Translator: Bram Sample and John Modern'),
      translated(),
    );
    expect(r).toEqual({ ok: false, reason: 'unlisted-translator' });
  });

  it('accepts the exact structured Translator field', () => {
    const r = processGutenbergText(
      withHead('Translator: Bram Sample'),
      translated(),
    );
    expect(r).toMatchObject({ ok: true });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'keeps the hard word cap when maxWords is %s',
    (maxWords) => {
      const body = Array.from({ length: 700 }, () => STORY).join('\n\n');
      expect(processGutenbergText(wrap(body), plain(), { maxWords })).toEqual({
        ok: false,
        reason: 'oversized',
      });
    },
  );
});

describe('processGutenbergText word cap', () => {
  it('never allows more than the hard cap, even when maxWords is raised', () => {
    const body = Array.from({ length: 700 }, () => STORY).join('\n\n');
    expect(
      processGutenbergText(wrap(body), plain(), { maxWords: 1_000_000 }),
    ).toEqual({ ok: false, reason: 'oversized' });
  });
});

describe('processGutenbergText title page round 3', () => {
  const run = (body: string) => processGutenbergText(wrap(body), plain());
  const AMBIGUOUS = { ok: false, reason: 'title-page-ambiguous' };

  it.each([['By Dot Drawn'], ['Illustrated by Dot Drawn'], ['BY DOT DRAWN']])(
    'routes "%s" after a leading chapter heading to review',
    (line) => {
      expect(run(`CHAPTER I\n${line}\n\n${STORY}`)).toEqual(AMBIGUOUS);
    },
  );

  it('drops the header author byline after a leading chapter heading', () => {
    expect(run(`CHAPTER I\nBy Ada Example\n\n${STORY}`)).toMatchObject({
      ok: true,
      content: `Chapter I.\n\n${STORY}`,
    });
  });

  it('keeps "by the Sea" after a leading chapter heading as prose', () => {
    expect(run(`CHAPTER I\nby the Sea\n\n${STORY}`)).toMatchObject({
      ok: true,
      content: `Chapter I.\n\nby the Sea\n\n${STORY}`,
    });
  });

  it('does not review prose that follows a chapter heading after story text', () => {
    expect(run(`${STORY}\n\nCHAPTER II\nBy Dot Drawn\n\n${STORY}`)).toEqual(
      expect.objectContaining({
        ok: true,
        content: `${STORY}\n\nChapter II.\n\nBy Dot Drawn\n\n${STORY}`,
      }),
    );
  });

  it('drops "By Charles de Coster" for that header author', () => {
    const r = processGutenbergText(
      wrap(
        `Lantern Fox\n\nBy Charles de Coster\n\n${STORY}`,
        'Title: Lantern Fox\nAuthor: Charles de Coster',
      ),
      plain({ expect: { title: 'Lantern Fox', author: 'Coster' } }),
    );
    expect(r).toMatchObject({ ok: true, content: STORY });
  });

  it.each([['By Charles de la'], ['By Charles de'], ['By Hans van der']])(
    'keeps "%s": a particle must be followed by a capitalised name part',
    (line) => {
      expect(run(`Lantern Fox\n\n${line}\n\n${STORY}`)).toMatchObject({
        ok: true,
      });
    },
  );

  it.each([
    ['CHAPTER ONE', 'By Dot Drawn'],
    ['PREFACE', 'Illustrated by Dot Drawn'],
    ['STAVE ONE', 'ILLUSTRATED BY DOT DRAWN'],
    ['PREFACE', 'THE TALE OF THE LANTERN FOX'],
    ['FOREWORD', 'I wrote this little book for my children.'],
  ])('routes "%s" followed by "%s" to review', (heading, next) => {
    expect(run(`${heading}\n\n${next}\n\n${STORY}`)).toEqual(AMBIGUOUS);
    expect(run(`Lantern Fox\n\n${heading}\n\n${next}\n\n${STORY}`)).toEqual(
      AMBIGUOUS,
    );
  });
});

describe('processGutenbergText header and marker strictness', () => {
  const listed = (extraHead: string) =>
    processGutenbergText(
      wrap(STORY, `Title: Lantern Fox\nAuthor: Ada Example\n${extraHead}`),
      plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
    );

  it('routes a second, different Translator field to review', () => {
    expect(listed('Translator: Bram Sample\nTranslator: John Modern')).toEqual({
      ok: false,
      reason: 'unlisted-translator',
    });
  });

  it('reads an indented Translator field', () => {
    expect(listed('  Translator: John Modern')).toEqual({
      ok: false,
      reason: 'unlisted-translator',
    });
  });

  it('checks a name inside parentheses in the Translator field', () => {
    expect(listed('Translator: Bram Sample (and John Modern)')).toEqual({
      ok: false,
      reason: 'unlisted-translator',
    });
  });

  it('still accepts life dates in parentheses after the listed translator', () => {
    expect(listed('Translator: Bram Sample (1820-1900)')).toMatchObject({
      ok: true,
    });
  });

  it('routes a translation credit continued with "and" on the next line to review', () => {
    expect(listed('Translated by Bram Sample\nand John Modern')).toEqual({
      ok: false,
      reason: 'copyright-signal',
    });
  });

  it('does not end the body at an END marker line without its closing stars', () => {
    const body = `${STORY}\n\n*** END OF THE PROJECT GUTENBERG EBOOK X\n\nThe fox slept.`;
    expect(processGutenbergText(wrap(body), plain())).toEqual({
      ok: false,
      reason: 'residual-reference',
    });
  });

  it('does not start the body at a START marker line without its closing stars', () => {
    const text = `Title: Lantern Fox\nAuthor: Ada Example\n\n*** START OF THE PROJECT GUTENBERG EBOOK X\n\n${STORY}\n\n*** END OF THE PROJECT GUTENBERG EBOOK X ***\n`;
    expect(processGutenbergText(text, plain())).toEqual({
      ok: false,
      reason: 'no-start-marker',
    });
  });

  it('keeps bracketed prose that only starts with the word illustrations', () => {
    const line =
      'The fox wrote [illustrations are in the next room] in her journal.';
    expect(processGutenbergText(wrap(`${STORY}\n\n${line}`), plain())).toEqual(
      expect.objectContaining({ ok: true, content: `${STORY}\n\n${line}` }),
    );
  });

  it('looks up a header field in linear time', () => {
    const make = (n: number) =>
      wrap(
        STORY,
        `Title:${' '.repeat(n)}Lantern\u2028Fox\nAuthor: Ada Example`,
      );
    expect(growthRatio(make, 20_000)).toBeLessThan(MAX_GROWTH_RATIO);
  }, 60_000);
});

describe('processGutenbergText review round 2', () => {
  const listed = (extraHead: string) =>
    processGutenbergText(
      wrap(STORY, `Title: Lantern Fox\nAuthor: Ada Example\n${extraHead}`),
      plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
    );

  it('routes a partial translator name to review', () => {
    expect(listed('Translator: Bram')).toEqual({
      ok: false,
      reason: 'unlisted-translator',
    });
  });

  it('routes a Translator field holding only life dates to review', () => {
    expect(listed('Translator: (1820-1900)')).toEqual({
      ok: false,
      reason: 'unlisted-translator',
    });
  });

  it('reads a full-width Translator label', () => {
    expect(
      processGutenbergText(
        wrap(
          STORY,
          'Title: Lantern Fox\nAuthor: Ada Example\n\uff34\uff52\uff41\uff4e\uff53\uff4c\uff41\uff54\uff4f\uff52: John Modern',
        ),
        plain(),
      ),
    ).toEqual({ ok: false, reason: 'unlisted-translator' });
  });

  it('routes a translation credit continued with "with" to review', () => {
    expect(listed('Translated by Bram Sample\nwith John Modern')).toEqual({
      ok: false,
      reason: 'copyright-signal',
    });
  });

  it('routes a second END marker for another book to review instead of cutting the story', () => {
    const body = `${STORY}\n\n*** END OF THE PROJECT GUTENBERG EBOOK OTHER ***\n\nThe fox slept.`;
    expect(processGutenbergText(wrap(body), plain())).toEqual({
      ok: false,
      reason: 'marker-ambiguous',
    });
  });

  it('routes a second START marker inside the story to review', () => {
    const body = `${STORY}\n\n*** START OF THE PROJECT GUTENBERG EBOOK X ***\n\nThe fox slept.`;
    expect(processGutenbergText(wrap(body), plain())).toEqual({
      ok: false,
      reason: 'marker-ambiguous',
    });
  });

  it('keeps a word that only ends in "book" before a number', () => {
    const line = 'She opened casebook 12 and read the first page.';
    expect(processGutenbergText(wrap(`${STORY}\n\n${line}`), plain())).toEqual(
      expect.objectContaining({ ok: true, content: `${STORY}\n\n${line}` }),
    );
  });

  it('keeps bracketed prose that starts with the word Illustration and a space', () => {
    const line =
      'The fox wrote [Illustration is the title of my book] in her journal.';
    expect(processGutenbergText(wrap(`${STORY}\n\n${line}`), plain())).toEqual(
      expect.objectContaining({ ok: true, content: `${STORY}\n\n${line}` }),
    );
  });
});

describe('processGutenbergText review round 3', () => {
  const head = (extra: string) =>
    `Title: Lantern Fox\nAuthor: Ada Example\n${extra}`;
  const withListed = (
    extraHead: string,
    translator = { name: 'Bram Sample', deathYear: 1900 },
  ) =>
    processGutenbergText(wrap(STORY, head(extraHead)), plain({ translator }));

  it('routes a second, different Author field to review', () => {
    expect(
      processGutenbergText(wrap(STORY, head('Author: John Modern')), plain()),
    ).toEqual({ ok: false, reason: 'header-mismatch' });
  });

  it('routes a second, different Title field to review', () => {
    expect(
      processGutenbergText(wrap(STORY, head('Title: Other Book')), plain()),
    ).toEqual({ ok: false, reason: 'header-mismatch' });
  });

  it('routes a Translator field continued on an indented line to review', () => {
    expect(withListed('Translator: Bram Sample,\n    John Modern')).toEqual({
      ok: false,
      reason: 'unlisted-translator',
    });
  });

  it('routes the listed translator names in another order to review', () => {
    expect(
      withListed('Translator: Paul Jean', {
        name: 'Jean Paul',
        deathYear: 1900,
      }),
    ).toEqual({ ok: false, reason: 'unlisted-translator' });
  });

  it('routes START and END markers naming different works to review', () => {
    const text = `${head('')}\n*** START OF THE PROJECT GUTENBERG EBOOK X ***\n\n${STORY}\n\n*** END OF THE PROJECT GUTENBERG EBOOK OTHER ***\n`;
    expect(processGutenbergText(text, plain())).toEqual({
      ok: false,
      reason: 'marker-ambiguous',
    });
  });

  it('treats an illustration keyword at the end of a paragraph as unclosed', () => {
    expect(
      processGutenbergText(wrap(`${STORY} [Illustration`), plain()),
    ).toEqual({ ok: false, reason: 'illustration-unclosed' });
  });

  it('checks a leading byline in linear time', () => {
    const make = (n: number) => wrap(`By a${'.'.repeat(n)}x\n\n${STORY}`);
    expect(growthRatio(make, 5_000)).toBeLessThan(MAX_GROWTH_RATIO);
  }, 60_000);
});

describe('processGutenbergText review round 4', () => {
  const head = (extra: string) =>
    `Title: Lantern Fox\nAuthor: Ada Example\n${extra}`;
  const withHead = (extra: string) =>
    processGutenbergText(wrap(STORY, head(extra)), plain());
  const contentOf = (body: string) => {
    const r = processGutenbergText(wrap(body), plain());
    return r.ok ? r.content : r;
  };

  it.each([
    'Copyright 2001 John Modern',
    'Copyright (C) 2001 John Modern',
    '© 2001 John Modern',
    'Copyright by John Modern',
  ])('routes an affirmative copyright notice to review: %s', (line) => {
    expect(withHead(line)).toEqual({ ok: false, reason: 'copyright-signal' });
  });

  it('accepts the standard disclaimer that mentions copyright laws', () => {
    expect(
      withHead(
        'Copyright laws are changing all over the world. Be sure to check the\ncopyright laws for your country before downloading or redistributing\nthis or any other Project Gutenberg eBook.',
      ),
    ).toMatchObject({ ok: true });
  });

  it.each([
    'Copyright Status: Public domain except for the translation, which is copyrighted.',
    'Copyright Status: Not copyrighted in the United States, but copyrighted elsewhere.',
  ])('routes a qualified copyright status to review: %s', (line) => {
    expect(withHead(line)).toEqual({ ok: false, reason: 'copyright-signal' });
  });

  it.each([
    'Copyright Status: Not copyrighted in the United States.',
    'Copyright Status: Public domain',
  ])('accepts a plain public-domain status: %s', (line) => {
    expect(withHead(line)).toMatchObject({ ok: true });
  });

  it.each(['List of Plates', 'Coloured Plates', 'List of Coloured Plates'])(
    'routes a mixed-case contents heading to review: %s',
    (heading) => {
      expect(
        contentOf(`${heading}\n\nI. The Wood\nII. The Lantern\n\n${STORY}`),
      ).toEqual({ ok: false, reason: 'table-of-contents-ambiguous' });
    },
  );

  it('checks a capitalised leading byline in linear time', () => {
    const make = (n: number) => wrap(`By A${'.'.repeat(n)} x\n\n${STORY}`);
    expect(growthRatio(make, 5_000)).toBeLessThan(MAX_GROWTH_RATIO);
  }, 60_000);

  it.each(['and John Modern', '& John Modern', 'with John Modern'])(
    'routes an unindented translator continuation to review: %s',
    (continuation) => {
      expect(
        processGutenbergText(
          wrap(STORY, head(`Translator: Bram Sample\n${continuation}`)),
          plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
        ),
      ).toEqual({ ok: false, reason: 'unlisted-translator' });
    },
  );

  it('accepts an independent field after the translator', () => {
    expect(
      processGutenbergText(
        wrap(STORY, head('Translator: Bram Sample\nLanguage: English')),
        plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
      ),
    ).toMatchObject({ ok: true });
  });

  it.each([
    'This eBook was produced by Jane Doe.\nThe fox ran home.',
    'Produced by Jane Doe and the Online Distributed Proofreading Team.\nThe fox ran home.',
    'Produced by Jane Doe at www.example.org.\nThe fox ran home.',
  ])('never deletes story text after a producer credit: %j', (para) => {
    expect(contentOf(`${para}\n\n${STORY}`)).toEqual({
      ok: false,
      reason: 'boilerplate-ambiguous',
    });
    expect(contentOf(`${STORY}\n\n${para}`)).toEqual({
      ok: false,
      reason: 'boilerplate-mid-body',
    });
  });

  it.each([
    "[Transcriber's Note: spelling.\n\nSome notes.\nCHAPTER II. HOME\nThe fox left.]",
    "[Transcriber's Note: spelling.\nCHAPTER II. HOME\nThe fox left.]",
  ])('a chapter on any line of a note fails closed: %j', (note) => {
    expect(contentOf(`${STORY}\n\n${note}\n\n${STORY}`)).toEqual({
      ok: false,
      reason: 'transcriber-note-unclosed',
    });
  });
});

describe('processGutenbergText review round 5', () => {
  const head = (extra: string) =>
    `Title: Lantern Fox\nAuthor: Ada Example\n${extra}`;
  const contentOf = (body: string) => {
    const r = processGutenbergText(wrap(body), plain());
    return r.ok ? r.content : r;
  };
  const listed = { name: 'Bram Sample', deathYear: 1900 };

  it.each([
    ['Translator : John Modern', plain()],
    ['Translator\t: John Modern', plain()],
    ['Title : Other Book', plain()],
    ['Author : John Modern', plain()],
  ])('routes a spaced field label to review: %j', (line, e) => {
    expect(processGutenbergText(wrap(STORY, head(line)), e)).toEqual({
      ok: false,
      reason: 'header-mismatch',
    });
  });

  it('keeps an independent field after the header valid', () => {
    expect(
      processGutenbergText(wrap(STORY, head('Language: English')), plain()),
    ).toMatchObject({ ok: true });
  });

  it.each([
    `Translated by Bram Sample${' '.repeat(40)}and John Modern`,
    `Translated by Bram Sample${' '.repeat(200)}and John Modern`,
    `Translated by Bram Sample${')'.repeat(45)} and John Modern`,
  ])('checks a credit past the lookahead window: %j', (credit) => {
    expect(
      processGutenbergText(
        wrap(STORY, head(`Translator: Bram Sample\n${credit}`)),
        plain({ translator: listed }),
      ),
    ).toEqual({ ok: false, reason: 'copyright-signal' });
  });

  it('routes a listed free-text credit with trailing spaces to review', () => {
    expect(
      processGutenbergText(
        wrap(
          STORY,
          head(
            `Translator: Bram Sample\nTranslated by Bram Sample${' '.repeat(60)}`,
          ),
        ),
        plain({ translator: listed }),
      ),
    ).toEqual({ ok: false, reason: 'copyright-signal' });
  });

  it.each([
    'This eBook was produced by JANE DOE. The fox ran home.',
    'This eBook was produced by JANE DOE. The Fox Ran Home.',
    'This eBook was produced by JOHN Q. The fox ran home.',
    'This eBook was produced by JANE DOE Jr. The fox ran home.',
    'This eBook was produced by Jane Doe and the fox ran home.',
    'This eBook was produced by J. R. Smith and the fox ran home.',
    'This eBook was produced by Acme Inc. The fox ran home.',
    'This eBook was produced in 1999. The fox ran home.',
    'Produced by Jane Doe at the Online Distributed Proofreading Team and the fox ran home.',
  ])('never deletes prose attached to a producer credit: %j', (para) => {
    expect(contentOf(`${para}\n\n${STORY}`)).toEqual({
      ok: false,
      reason: 'boilerplate-ambiguous',
    });
  });

  it.each([
    'This eBook was produced by JANE DOE.',
    'This eBook was produced by J. R. Smith.',
    'Produced by Acme Inc. and the Online Distributed Proofreading Team.',
  ])('still drops a standalone producer credit: %j', (para) => {
    expect(contentOf(`${para}\n\n${STORY}`)).toBe(STORY);
  });

  it.each([
    'CHAPTER I\n\nBy Dot Drawn\n\nA small fox went home.',
    'CHAPTER I\nBy Dot Drawn\n\nA small fox went home.',
  ])('checks a byline after a leading heading: %j', (body) => {
    expect(contentOf(body)).toEqual({
      ok: false,
      reason: 'title-page-ambiguous',
    });
  });

  it('keeps a byline-shaped line after story prose', () => {
    expect(contentOf(`CHAPTER I\n\n${STORY}\n\nBy Dot Drawn\n\nThe end.`)).toBe(
      `Chapter I.\n\n${STORY}\n\nBy Dot Drawn\n\nThe end.`,
    );
  });
});

describe('processGutenbergText whole-header and boilerplate allowlist', () => {
  const realHeader = (id: string) =>
    fx(`real-headers/pg${id}.txt`).toString('utf8');
  const withRealHeader = (id: string, body: string) => {
    const header = realHeader(id);
    const label = /EBOOK (.*) \*\*\*/.exec(header)?.[1] ?? '';
    return `${header}\n${body}\n\n*** END OF THE PROJECT GUTENBERG EBOOK ${label} ***\n`;
  };

  it.each([
    ['14838', { title: 'Peter Rabbit', author: 'Potter' }],
    ['11757', { title: 'Velveteen', author: 'Williams' }],
    ['11', { title: 'Alice', author: 'Carroll' }],
    ['55', { title: 'Wizard of Oz', author: 'Baum' }],
    ['16', { title: 'Peter', author: 'Barrie' }],
    ['2781', { title: 'Just So', author: 'Kipling' }],
    ['2591', { title: 'Grimm', author: 'Grimm' }],
    ['503', { title: 'Blue Fairy', author: 'Lang' }],
    ['1597', { title: 'Andersen', author: 'Andersen' }],
    ['27200', { title: 'Andersen', author: 'Andersen' }],
  ])('accepts the real header of ebook %s', (id, expectHeader) => {
    expect(
      processGutenbergText(
        withRealHeader(id, STORY),
        plain({ expect: expectHeader }),
      ),
    ).toEqual(expect.objectContaining({ ok: true, content: STORY }));
  });

  it('accepts the real header of ebook 21 with its listed translator', () => {
    expect(
      processGutenbergText(
        withRealHeader('21', STORY),
        entry({
          translator: { name: 'George Fyler Townsend', deathYear: 1900 },
          expect: { title: 'Aesop', author: 'Aesop', translator: 'Townsend' },
        }),
      ),
    ).toMatchObject({ ok: true, content: STORY });
  });

  it.each([
    'Produced by David Reed',
    'Produced by Al Haines',
    'This eBook is courtesy of the Celebration of Women Writers, online at\nhttp://digital.library.upenn.edu/women/.',
  ])('drops real producer boilerplate after a real header: %j', (para) => {
    expect(
      processGutenbergText(
        withRealHeader('14838', `${para}\n\n${STORY}`),
        plain({ expect: { title: 'Peter Rabbit', author: 'Potter' } }),
      ),
    ).toMatchObject({ ok: true, content: STORY });
  });

  it.each([
    [
      'an unknown header line',
      'Some note about this edition',
      'header-mismatch',
    ],
    [
      'a field repeated with the same value',
      'Title: Lantern Fox',
      'header-mismatch',
    ],
    ['an unlabelled name line', 'John Modern', 'header-mismatch'],
    ['an unknown field label', 'Compiler: John Modern', 'header-mismatch'],
    [
      'an altered disclaimer',
      'This eBook is for the use of anyone anywhere.',
      'header-mismatch',
    ],
    [
      'a free-text translation credit',
      'Translated by Bram Sample',
      'copyright-signal',
    ],
  ])('routes %s in the header to review', (_n, line, reason) => {
    expect(
      processGutenbergText(
        wrap(
          STORY,
          `Title: Lantern Fox\nAuthor: Ada Example\nTranslator: Bram Sample\n\n${line}`,
        ),
        plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
      ),
    ).toEqual({ ok: false, reason });
  });

  it.each([
    'This eBook was produced by Some Volunteers at a library.',
    'Michael S. Hart began the e-text effort.',
    'Michael Hart began the e-text effort.',
    'Michael Hart, Project Gutenberg founder.',
    'PG edition, revised.',
    'This PG edition has been updated.',
    'Transcribed from the 1894 edition by David Price, see pglaf.org',
    'End of the Project Gutenberg EBook of Another Book',
    'End of the Project Gutenberg EBook of Lantern Fox. The fox ran home.',
    'Produced by JOHN Q. The Fox Ran Home Again.',
  ])('routes boilerplate that matches no template to review: %j', (para) => {
    expect(processGutenbergText(wrap(`${STORY}\n\n${para}`), plain())).toEqual({
      ok: false,
      reason: 'boilerplate-mid-body',
    });
  });

  it('routes an over-long producer credit to review', () => {
    const names = Array.from(
      { length: 12 },
      () => 'Bartholomew Fitzgerald Montgomery Wellington',
    ).join(', ');
    expect(
      processGutenbergText(wrap(`${STORY}\n\nProduced by ${names}.`), plain()),
    ).toEqual({ ok: false, reason: 'boilerplate-mid-body' });
  });

  it('routes an indented second translator line to review', () => {
    expect(
      processGutenbergText(
        wrap(
          STORY,
          'Title: Lantern Fox\nAuthor: Ada Example\nTranslator: Bram Sample\n    John Modern',
        ),
        plain({ translator: { name: 'Bram Sample', deathYear: 1900 } }),
      ),
    ).toEqual({ ok: false, reason: 'unlisted-translator' });
  });

  it('drops every templated producer credit and nothing else', () => {
    expect(
      processGutenbergText(wrap(`Produced by Jane Doe.\n\n${STORY}`), plain()),
    ).toMatchObject({ ok: true, content: STORY });
  });

  it('drops the end-of-book line naming the header title', () => {
    expect(
      processGutenbergText(
        wrap(
          `${STORY}\n\nEnd of the Project Gutenberg EBook of Lantern Fox, by Ada Example`,
        ),
        plain(),
      ),
    ).toMatchObject({ ok: true, content: STORY });
  });
});
