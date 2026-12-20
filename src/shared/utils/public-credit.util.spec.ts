import { maskSourceFieldsForPublic } from './public-credit.util';

const pd = (over = {}) => ({
  id: 's1',
  title: 'T',
  licenseCode: 'PD-US',
  sourceName: 'gutenberg',
  sourceUrl: 'https://example.org/ebooks/1',
  attributionText: 'T by A. Public domain in the United States.',
  authorName: 'A',
  licenseUrl: 'https://example.org/pdm',
  ...over,
});

describe('maskSourceFieldsForPublic', () => {
  it('nulls sourceName and sourceUrl for PD-US, keeps the public credit', () => {
    const out = maskSourceFieldsForPublic(pd());
    expect(out.sourceName).toBeNull();
    expect(out.sourceUrl).toBeNull();
    expect(out.attributionText).toContain('Public domain');
    expect(out.authorName).toBe('A');
    expect(out.licenseCode).toBe('PD-US');
    expect(out.licenseUrl).toBe('https://example.org/pdm');
  });

  it('masks when sourceName is gutenberg even if licenseCode is missing', () => {
    const out = maskSourceFieldsForPublic(pd({ licenseCode: null }));
    expect(out.sourceName).toBeNull();
    expect(out.sourceUrl).toBeNull();
  });

  it('leaves other licences (CC BY needs the link back) untouched', () => {
    const cc = pd({ licenseCode: 'CC-BY-4.0', sourceName: 'bookdash' });
    expect(maskSourceFieldsForPublic(cc)).toEqual(cc);
  });

  it('reaches nested rows: arrays, wrappers, includes, favourites', () => {
    const out = maskSourceFieldsForPublic({
      data: [{ story: pd() }, { id: 'x', story: { ...pd(), images: [] } }],
      page: { items: [pd()] },
    });
    for (const s of [out.data[0].story, out.data[1].story, out.page.items[0]]) {
      expect(s.sourceName).toBeNull();
      expect(s.sourceUrl).toBeNull();
    }
  });

  it('does not mutate its input (cached objects stay intact)', () => {
    const input = { story: pd() };
    const copy = JSON.parse(JSON.stringify(input));
    maskSourceFieldsForPublic(input);
    expect(input).toEqual(copy);
  });

  it('returns the same reference when nothing needs masking', () => {
    const o = { a: [1, 2], b: { c: 'd' } };
    expect(maskSourceFieldsForPublic(o)).toBe(o);
  });

  it('keeps Dates, Buffers and nulls, and survives cycles', () => {
    const d = new Date();
    const cyc: any = { name: 'c', story: pd(), when: d };
    cyc.self = cyc;
    const out = maskSourceFieldsForPublic(cyc);
    expect(out.when).toBe(d);
    expect(out.story.sourceName).toBeNull();
    expect(maskSourceFieldsForPublic(null)).toBeNull();
    expect(maskSourceFieldsForPublic('x')).toBe('x');
  });

  it('works on class instances without losing their prototype', () => {
    class Dto {
      licenseCode = 'PD-US';
      sourceName: string | null = 'gutenberg';
      sourceUrl: string | null = 'https://x';
    }
    const out = maskSourceFieldsForPublic(new Dto());
    expect(out).toBeInstanceOf(Dto);
    expect(out.sourceName).toBeNull();
  });

  describe('extra masking rules', () => {
    it.each([
      'https://www.gutenberg.org/ebooks/1',
      'https://gutenberg.org/x',
      'http://aleph.gutenberg.org/1/2',
      'https://www.gutenberg.ca/x',
      'https://GUTENBERG.NET/x',
    ])('masks any row whose sourceUrl host is a gutenberg site: %s', (url) => {
      const out = maskSourceFieldsForPublic({
        licenseCode: 'CC0',
        sourceName: 'other',
        sourceUrl: url,
        attributionText: 'a',
      });
      expect(out.sourceUrl).toBeNull();
      expect(out.sourceName).toBeNull();
    });

    it.each([' Gutenberg ', 'Project Gutenberg', 'GUTENBERG-mirror'])(
      'masks sourceName matching /gutenberg/i after trim: %s',
      (n) => {
        const out = maskSourceFieldsForPublic({
          sourceName: n,
          sourceUrl: 'https://x.test/1',
        });
        expect(out.sourceName).toBeNull();
        expect(out.sourceUrl).toBeNull();
      },
    );

    it('masks an object that only has sourceUrl on a gutenberg host', () => {
      const out = maskSourceFieldsForPublic({
        sourceUrl: 'https://www.gutenberg.org/ebooks/9',
      });
      expect(out.sourceUrl).toBeNull();
    });

    it('does not mask a look-alike host or an unrelated licence', () => {
      const a = {
        licenseCode: 'CC-BY-4.0',
        sourceName: 'bookdash',
        sourceUrl: 'https://notgutenberg.org.example.com/x',
      };
      expect(maskSourceFieldsForPublic(a).sourceUrl).toBe(a.sourceUrl);
    });

    it.each([
      'https://gutenberg.example.org/book',
      'https://example.org/gutenberg/book',
      'https://mirror.example.net/pub/gutenberg/1/2/12/12.txt',
      'https://mirrors.xmission.com/debian/pool/x',
    ])(
      'keeps the CC BY link to a host that is not a known Gutenberg site: %s',
      (url) => {
        const row = {
          licenseCode: 'CC-BY-4.0',
          sourceName: 'storyweaver',
          sourceUrl: url,
        };
        const out = maskSourceFieldsForPublic(row);
        expect(out.sourceUrl).toBe(url);
        expect(out.sourceName).toBe('storyweaver');
      },
    );

    it.each([
      'https://www.gutenberg.net.au/ebooks/1',
      'https://www.projectgutenberg.org/1',
      'https://gutenberg.pglaf.org/1/2/12',
      'https://www.readingroo.ms/1/2/12',
    ])('masks a row on a known Gutenberg mirror host: %s', (url) => {
      const out = maskSourceFieldsForPublic({
        licenseCode: 'CC0',
        sourceName: 'other',
        sourceUrl: url,
      });
      expect(out.sourceUrl).toBeNull();
      expect(out.sourceName).toBeNull();
    });

    it.each([
      'example.org/gutenberg/x',
      '/gutenberg/x',
      '/gutenberg.org/ebooks/1',
      'not a url gutenberg %%',
      'http://[gutenberg',
    ])(
      'keeps a scheme-less, relative or unparseable CC BY link that is not on a Gutenberg host: %s',
      (url) => {
        const row = {
          licenseCode: 'CC-BY-4.0',
          sourceName: 'storyweaver',
          sourceUrl: url,
        };
        const out = maskSourceFieldsForPublic(row);
        expect(out.sourceUrl).toBe(url);
        expect(out.sourceName).toBe('storyweaver');
      },
    );

    it.each([
      'gutenberg.org/ebooks/1',
      ' www.gutenberg.org/ebooks/1',
      '//www.gutenberg.org/x',
      'mirrors.xmission.com/gutenberg/1/2/3',
    ])('masks a scheme-less Gutenberg link: %s', (url) => {
      const out = maskSourceFieldsForPublic({
        licenseCode: 'CC-BY-4.0',
        sourceName: 'storyweaver',
        sourceUrl: url,
      });
      expect(out.sourceUrl).toBeNull();
      expect(out.sourceName).toBeNull();
    });

    it.each([
      'gutenberg.org:443/ebooks/1',
      'mirrors.xmission.com:443/gutenberg/1/2',
      'https://gutenberg.org:443/x',
      'ftp://gutenberg.org/x',
      'ftp://ftp.ibiblio.org/pub/docs/books/gutenberg/1',
      'file://gutenberg.org/x',
      'mailto:x@gutenberg.org',
      'user@gutenberg.org/x',
      'https://user:pw@gutenberg.org/x',
      'gutenberg.org./x',
      'HTTPS://WWW.GUTENBERG.ORG/X',
      'https://ｇｕｔｅｎｂｅｒｇ.org/x',
      'https:\\\\gutenberg.org\\x',
      'https:gutenberg.org/x',
      '\\\\gutenberg.org/x',
      '/\\gutenberg.org/x',
      '\tgutenberg.org/x\n',
      'https://guten\tberg.org/x',
    ])('masks a link whose parsed host is a Gutenberg site: %j', (url) => {
      const out = maskSourceFieldsForPublic({
        licenseCode: 'CC-BY-4.0',
        sourceName: 'storyweaver',
        sourceUrl: url,
      });
      expect(out.sourceUrl).toBeNull();
      expect(out.sourceName).toBeNull();
    });

    it.each([
      'example.org:443/gutenberg/x',
      'localhost:3000/gutenberg',
      'javascript:alert(1)',
      'mailto:a@b',
      'data:text/plain,gutenberg',
      'http://[::1]/gutenberg',
      '[::1]:80/gutenberg',
      'https://[gutenberg.org]/x',
      'https://gutenberg.org@example.org/x',
      'https://gutenberg.org%2F@example.org/x',
      'https://gutenbërg.org/x',
      'https://www.gutenberg.org:abc/x',
      'gutenberg.org:abc/x',
      'https://gutenberg.org\u0000/x',
      '\u0000gutenberg.org',
      '#gutenberg',
      '   ',
      '',
    ])(
      'keeps a link whose parsed host is not a Gutenberg site, or that has no host: %j',
      (url) => {
        const row = {
          licenseCode: 'CC-BY-4.0',
          sourceName: 'storyweaver',
          sourceUrl: url,
        };
        const out = maskSourceFieldsForPublic(row);
        expect(out.sourceUrl).toBe(url);
        expect(out.sourceName).toBe('storyweaver');
      },
    );

    it('never returns an unmasked row through a cyclic back-reference', () => {
      const cyc: any = { story: pd() };
      cyc.self = cyc;
      const out = maskSourceFieldsForPublic(cyc);
      expect(out.story.sourceName).toBeNull();
      expect(out.story.sourceUrl).toBeNull();
      expect(out.self).toBeNull();
    });

    it('stops at a depth cap instead of overflowing the stack', () => {
      let deep: any = {
        story: {
          licenseCode: 'PD-US',
          sourceName: 'gutenberg',
          sourceUrl: 'https://www.gutenberg.org/1',
        },
      };
      for (let i = 0; i < 20_000; i++) deep = { child: deep };
      expect(() => maskSourceFieldsForPublic(deep)).not.toThrow();
    });

    it('drops, rather than passes through, a subtree beyond the depth cap', () => {
      let deep: any = {
        story: {
          licenseCode: 'PD-US',
          sourceName: 'gutenberg',
          sourceUrl: 'https://www.gutenberg.org/1',
        },
      };
      for (let i = 0; i < 70; i++) deep = { child: deep };
      expect(JSON.stringify(maskSourceFieldsForPublic(deep))).not.toMatch(
        /gutenberg/i,
      );
    });

    it('masks the output of toJSON on a row that serialises itself', () => {
      const row = { toJSON: () => pd() };
      const json = JSON.parse(JSON.stringify(maskSourceFieldsForPublic(row)));
      expect(json.sourceName).toBeNull();
      expect(json.sourceUrl).toBeNull();
      expect(json.authorName).toBe('A');
    });

    it('masks a toJSON row nested in an array', () => {
      const out = maskSourceFieldsForPublic({
        items: [{ toJSON: () => pd() }],
      });
      expect(JSON.stringify(out)).not.toMatch(/gutenberg|example\.org\/ebooks/);
    });

    it('masks a serialisation that omits licenseCode when the original row is PD-US', () => {
      const row = {
        licenseCode: 'PD-US',
        sourceName: 'archive',
        toJSON: () => ({
          title: 'T',
          sourceName: 'archive',
          sourceUrl: 'https://archive.example/work',
        }),
      };
      const json = JSON.parse(JSON.stringify(maskSourceFieldsForPublic(row)));
      expect(json).toEqual({ title: 'T', sourceName: null, sourceUrl: null });
    });

    it('calls toJSON with the real property key', () => {
      const keyed = {
        toJSON: (key: string) => (key === 'story' ? pd() : {}),
      };
      const out = maskSourceFieldsForPublic({ story: keyed });
      expect(JSON.stringify(out)).not.toMatch(/gutenberg|example\.org\/ebooks/);
      expect(JSON.parse(JSON.stringify(out)).story.authorName).toBe('A');
    });

    it('calls toJSON with the array index as key', () => {
      const keyed = {
        toJSON: (key: string) => (key === '1' ? pd() : {}),
      };
      const out = maskSourceFieldsForPublic([{}, keyed]);
      expect(JSON.stringify(out)).not.toMatch(/gutenberg|example\.org\/ebooks/);
    });

    it('drops an object whose toJSON throws', () => {
      const bad = {
        sourceUrl: 'https://www.gutenberg.org/1',
        toJSON: () => {
          throw new Error('boom');
        },
      };
      expect(JSON.stringify(maskSourceFieldsForPublic({ bad }))).not.toMatch(
        /gutenberg/i,
      );
    });

    it('keeps the same reference for a toJSON value with nothing to mask', () => {
      const dec = { toJSON: () => '1.50' };
      const wrapper = { price: dec };
      expect(maskSourceFieldsForPublic(wrapper)).toBe(wrapper);
    });

    it.each([
      'https://gutenberg.pglaf.org/1/2/3/12345/12345-0.txt',
      'http://www.pglaf.org/x',
      'https://gutenberg.readingroo.ms/1/2/3',
      'https://mirrors.xmission.com/gutenberg/1/2/3',
      'https://aleph.gutenberg.org/1/2/3',
    ])('masks a sourceUrl on a Gutenberg mirror: %s', (sourceUrl) => {
      const out = maskSourceFieldsForPublic({
        sourceName: 'x',
        sourceUrl,
      });
      expect(out.sourceUrl).toBeNull();
    });

    it('still masks within the cap (depth 60)', () => {
      let deep: any = {
        story: {
          licenseCode: 'PD-US',
          sourceName: 'gutenberg',
          sourceUrl: 'https://www.gutenberg.org/1',
        },
      };
      for (let i = 0; i < 60; i++) deep = { child: deep };
      let cur = maskSourceFieldsForPublic(deep);
      for (let i = 0; i < 60; i++) cur = cur.child;
      expect(cur.story.sourceName).toBeNull();
    });
  });
});
