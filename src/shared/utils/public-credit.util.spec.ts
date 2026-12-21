import { Prisma } from '@prisma/client';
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

  describe('matches native JSON.stringify outside the masked keys', () => {
    type Rec = Record<string, unknown>;
    const withProto = (o: Rec, proto: object) =>
      Object.assign(Object.create(proto) as Rec, o);
    class Getters {
      id = 1;
      get hidden() {
        return 'prototype getter';
      }
    }
    const candidates: [string, () => unknown][] = [
      [
        'a non-enumerable field',
        () => Object.defineProperty({ a: 1 }, 'b', { value: 2 }),
      ],
      ['a symbol-keyed field', () => ({ a: 1, [Symbol('s')]: 2 })],
      ['an inherited enumerable field', () => withProto({ a: 1 }, { b: 2 })],
      ['a class instance with a prototype getter', () => new Getters()],
      ['a Map', () => new Map([['a', 1]])],
      ['a Set', () => new Set([1])],
      ['a typed array', () => new Uint8Array([1, 2])],
      ['a Date', () => new Date(0)],
      ['an own __proto__ key', () => JSON.parse('{"__proto__":{"x":1},"y":2}')],
      ['a frozen object', () => Object.freeze({ a: 1, sourceName: 'x' })],
      [
        'a hook that changes a later field',
        () => {
          let late = 'old';
          const p: Rec = {
            a: {
              toJSON: () => {
                late = 'new';
                return 1;
              },
            },
          };
          Object.defineProperty(p, 'c', { enumerable: true, get: () => late });
          return p;
        },
      ],
      [
        'a getter that changes a later field',
        () => {
          const p: Rec = {};
          let late = 'old';
          Object.defineProperty(p, 'a', {
            enumerable: true,
            get: () => {
              late = 'new';
              return 1;
            },
          });
          Object.defineProperty(p, 'b', { enumerable: true, get: () => late });
          return p;
        },
      ],
    ];
    const native = (input: unknown, nulled: boolean) => {
      const out = JSON.parse(JSON.stringify(input) ?? 'null') as Rec;
      const row = (Array.isArray(out.row) ? out.row[0] : out.row) as Rec | null;
      if (nulled && row && typeof row === 'object' && !Array.isArray(row)) {
        for (const k of ['sourceName', 'sourceUrl'])
          if (k in row) row[k] = null;
      }
      return JSON.stringify(out);
    };

    describe.each([
      ['a row that does not qualify', 'CC-BY-4.0', false],
      ['a PD-US row', 'PD-US', true],
    ])('toJSON on %s', (_label, licenseCode, nulled) => {
      it.each(candidates)('returns %s as native does', (_name, project) => {
        const input = () => ({ row: { licenseCode, toJSON: project } });
        expect(JSON.stringify(maskSourceFieldsForPublic(input()))).toBe(
          native(input(), nulled),
        );
      });

      it.each(candidates)(
        'returns %s inside an array as native does',
        (_name, project) => {
          const input = () => ({ row: [{ licenseCode, toJSON: project }] });
          expect(JSON.stringify(maskSourceFieldsForPublic(input()))).toBe(
            native(input(), nulled),
          );
        },
      );
    });

    it('masks a PD-US projection nested inside another PD-US projection', () => {
      const inner = {
        licenseCode: 'PD-US',
        toJSON: () => ({
          sourceName: 'archive',
          sourceUrl: 'https://x.example',
        }),
      };
      const outer = { licenseCode: 'PD-US', toJSON: () => ({ inner }) };
      expect(JSON.stringify(maskSourceFieldsForPublic({ outer }))).toBe(
        '{"outer":{"inner":{"sourceName":null,"sourceUrl":null}}}',
      );
    });

    it('returns a row whose toJSON returns itself as native does', () => {
      const row = {
        licenseCode: 'CC-BY-4.0',
        sourceName: 'bookdash',
        toJSON() {
          return this;
        },
      };
      expect(JSON.stringify(maskSourceFieldsForPublic({ row }))).toBe(
        JSON.stringify({ row }),
      );
    });
  });

  describe('the forced projection mask', () => {
    const bookDash = {
      licenseCode: 'CC-BY-4.0',
      sourceName: 'bookdash',
      sourceUrl: 'https://bookdash.org/books/1',
    };

    it('reads a getter once and keeps the first value’s classification', () => {
      let reads = 0;
      const holder = {};
      Object.defineProperty(holder, 'story', {
        enumerable: true,
        get: () => (reads++ === 0 ? bookDash : { licenseCode: 'PD-US' }),
      });
      const text = JSON.stringify(maskSourceFieldsForPublic({ holder }));
      expect(reads).toBe(1);
      expect(text).toBe(JSON.stringify({ holder: { story: bookDash } }));
    });

    it('does not fail when a second getter read would throw', () => {
      let reads = 0;
      const holder = {};
      Object.defineProperty(holder, 'story', {
        enumerable: true,
        get: () => {
          if (reads++ > 0) throw new Error('second read');
          return bookDash;
        },
      });
      expect(() => maskSourceFieldsForPublic({ holder })).not.toThrow();
    });

    it.each([
      ['a Number', () => new Number(7)],
      ['a String', () => new String('s')],
      ['a Boolean', () => new Boolean(false)],
    ])(
      'unboxes %s returned by a PD-US row’s toJSON, as JSON.stringify does',
      (_label, box) => {
        const row = { licenseCode: 'PD-US', toJSON: box };
        expect(JSON.stringify(maskSourceFieldsForPublic({ row }))).toBe(
          JSON.stringify({ row }),
        );
      },
    );

    it('throws on a BigInt box returned by a PD-US row’s toJSON, as JSON.stringify does', () => {
      const row = { licenseCode: 'PD-US', toJSON: () => Object(BigInt(1)) };
      expect(() => JSON.stringify({ row })).toThrow(TypeError);
      expect(() => maskSourceFieldsForPublic({ row })).toThrow(TypeError);
    });
  });

  describe('returns what the client would receive, masked', () => {
    const asClient = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

    it('returns plain JSON: Dates as strings, functions and undefined dropped', () => {
      const when = new Date(0);
      const input = { when, fn: () => 1, gone: undefined, n: 1, story: pd() };
      expect(maskSourceFieldsForPublic(input)).toEqual({
        when: when.toISOString(),
        n: 1,
        story: { ...pd(), sourceName: null, sourceUrl: null },
      });
    });

    it.each([
      ['null', null],
      ['a string', 'x'],
      ['a number', 5],
      ['an array', [1, 'a', null]],
    ])('returns %s as the client would receive it', (_label, v) => {
      expect(maskSourceFieldsForPublic(v)).toEqual(asClient(v));
    });

    it('returns undefined for a value JSON.stringify drops', () => {
      expect(maskSourceFieldsForPublic(undefined)).toBeUndefined();
      expect(maskSourceFieldsForPublic(() => 1)).toBeUndefined();
    });

    it('throws the TypeError JSON.stringify throws on a cycle', () => {
      const cyc: Record<string, unknown> = { story: pd() };
      cyc.self = cyc;
      expect(() => JSON.stringify(cyc)).toThrow(TypeError);
      expect(() => maskSourceFieldsForPublic(cyc)).toThrow(TypeError);
    });

    it('masks a class instance and returns its JSON fields', () => {
      class Dto {
        licenseCode = 'PD-US';
        sourceName: string | null = 'gutenberg';
        sourceUrl: string | null = 'https://x';
      }
      expect(maskSourceFieldsForPublic(new Dto())).toEqual({
        licenseCode: 'PD-US',
        sourceName: null,
        sourceUrl: null,
      });
    });

    it('reads a getter once, so a later read cannot change what is sent', () => {
      let reads = 0;
      const clean = { ok: 1 };
      const row = {};
      Object.defineProperty(row, 'story', {
        enumerable: true,
        get: () => (reads++ < 2 ? clean : pd()),
      });
      const text = JSON.stringify(maskSourceFieldsForPublic({ row }));
      expect(text).toBe('{"row":{"story":{"ok":1}}}');
    });

    it('masks a row stored under an own __proto__ key', () => {
      const input: unknown = JSON.parse(
        `{"__proto__": ${JSON.stringify(pd())}}`,
      );
      const text = JSON.stringify(maskSourceFieldsForPublic(input));
      expect(text).not.toMatch(/gutenberg|example\.org\/ebooks/);
    });

    it('masks rows deeper than the old depth cap', () => {
      let deep: unknown = { story: pd() };
      for (let i = 0; i < 500; i++) deep = { child: deep };
      let cur = maskSourceFieldsForPublic(deep) as Record<string, any>;
      for (let i = 0; i < 500; i++) cur = cur.child;
      expect(cur.story.sourceName).toBeNull();
      expect(cur.story.sourceUrl).toBeNull();
    });

    it('serialises prototype-less objects and sparse arrays as JSON.stringify does', () => {
      const bare = Object.assign(Object.create(null) as object, pd());
      // eslint-disable-next-line no-sparse-arrays
      const sparse = [1, , 3];
      const out = maskSourceFieldsForPublic({ bare, sparse });
      expect(out).toEqual({
        bare: { ...pd(), sourceName: null, sourceUrl: null },
        sparse: [1, null, 3],
      });
    });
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

    it('rethrows the error of a toJSON that throws, as JSON.stringify would', () => {
      const bad = {
        sourceUrl: 'https://www.gutenberg.org/1',
        toJSON: () => {
          throw new Error('boom');
        },
      };
      expect(() => JSON.stringify({ bad })).toThrow('boom');
      expect(() => maskSourceFieldsForPublic({ bad })).toThrow('boom');
    });

    it('replaces a toJSON value with its single evaluation', () => {
      const toJSON = jest.fn(() => '1.50');
      const out = maskSourceFieldsForPublic({ price: { toJSON } });
      expect(out.price).toBe('1.50');
      expect(JSON.stringify(out)).toBe('{"price":"1.50"}');
      expect(toJSON).toHaveBeenCalledTimes(1);
    });

    it('serialises a Prisma Decimal exactly as before', () => {
      const row = { rateToUsd: new Prisma.Decimal('1.50000000') };
      expect(JSON.stringify(maskSourceFieldsForPublic(row))).toBe(
        JSON.stringify(row),
      );
    });

    it('serialises Buffers and native Dates as JSON.stringify does', () => {
      const row = { when: new Date(0), buf: Buffer.from('ab') };
      expect(JSON.stringify(maskSourceFieldsForPublic(row))).toBe(
        JSON.stringify(row),
      );
    });

    it('masks what a Date with an overridden toJSON returns, calling it once', () => {
      const when = new Date(0);
      const toJSON = jest.fn(() => ({
        sourceName: 'x',
        sourceUrl: 'https://www.gutenberg.org/1',
      }));
      Object.defineProperty(when, 'toJSON', { value: toJSON });
      const text = JSON.stringify(maskSourceFieldsForPublic({ when }));
      expect(text).toBe('{"when":{"sourceName":null,"sourceUrl":null}}');
      expect(toJSON).toHaveBeenCalledTimes(1);
    });

    describe('a hook that changes between calls is called once', () => {
      const unmasked = () => ({
        licenseCode: 'PD-US',
        sourceName: 'Project Gutenberg',
        sourceUrl: 'https://www.gutenberg.org/1',
      });
      const hook = (first: () => unknown, second: () => unknown) => {
        let calls = 0;
        const fn = jest.fn(() => (calls++ === 0 ? first() : second()));
        return fn;
      };

      it.each([
        ['clean first, unmasked second', () => ({ ok: 1 }), unmasked],
        ['unmasked first, clean second', unmasked, () => ({ ok: 1 })],
        ['itself first, unmasked second', null, unmasked],
      ])('%s', (_label, first, second) => {
        const row: Record<string, unknown> = { id: 1 };
        const toJSON = hook(
          first ??
            function (this: unknown) {
              return row;
            },
          second,
        );
        row.toJSON = function (this: unknown) {
          return toJSON.call(this) as unknown;
        };
        const text = JSON.stringify(maskSourceFieldsForPublic({ row }));
        expect(text).not.toMatch(/gutenberg/i);
        expect(toJSON).toHaveBeenCalledTimes(1);
      });

      it('is called once on an array that returns itself first', () => {
        const list: unknown[] & { toJSON?: unknown } = [1];
        const toJSON = hook(() => list, unmasked);
        list.toJSON = toJSON;
        const text = JSON.stringify(maskSourceFieldsForPublic({ list }));
        expect(text).toBe('{"list":[1]}');
        expect(toJSON).toHaveBeenCalledTimes(1);
      });

      it('is called once inside an array and inside a projection', () => {
        const inner = hook(() => ({ ok: 1 }), unmasked);
        const row = { toJSON: () => ({ nested: { toJSON: inner } }) };
        const text = JSON.stringify(
          maskSourceFieldsForPublic([row, { toJSON: inner }]),
        );
        expect(text).not.toMatch(/gutenberg/i);
        expect(inner).toHaveBeenCalledTimes(2);
      });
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

  describe('serialised output matches JSON.stringify of the masked value', () => {
    const serialise = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(maskSourceFieldsForPublic(v)) ?? 'null');
    const archive = {
      sourceName: 'archive',
      sourceUrl: 'https://archive.example/work',
    };

    it('masks the projection of a PD-US row when the projection has its own toJSON', () => {
      const row = {
        licenseCode: 'PD-US',
        toJSON: () => ({ title: 'T', ...archive, toJSON: () => ({ x: 1 }) }),
      };
      expect(serialise(row)).toEqual({
        title: 'T',
        sourceName: null,
        sourceUrl: null,
      });
    });

    it('masks a projection that qualifies by itself even when it has its own toJSON', () => {
      const row = {
        toJSON: () => ({ ...pd(), toJSON: () => ({ clean: true }) }),
      };
      const out = serialise({ story: row }) as {
        story: Record<string, unknown>;
      };
      expect(out.story.sourceName).toBeNull();
      expect(out.story.sourceUrl).toBeNull();
      expect(out.story.authorName).toBe('A');
    });

    it('does not let a masked projection run its prototype toJSON', () => {
      class Projection {
        sourceName = 'archive';
        toJSON() {
          return { sourceName: 'leaked' };
        }
      }
      const row = { licenseCode: 'PD-US', toJSON: () => new Projection() };
      expect(serialise({ row })).toEqual({ row: { sourceName: null } });
    });

    it('masks a PD-US row whose toJSON returns the original row from a closure', () => {
      const row: Record<string, unknown> = { ...pd() };
      row.toJSON = () => row;
      const out = serialise({ story: row }) as {
        story: Record<string, unknown>;
      };
      expect(out.story.sourceName).toBeNull();
      expect(out.story.sourceUrl).toBeNull();
    });

    it('masks a PD-US row whose toJSON returns this', () => {
      const row = {
        ...pd(),
        toJSON() {
          return this;
        },
      };
      const out = serialise(row) as Record<string, unknown>;
      expect(out.sourceName).toBeNull();
      expect(out.authorName).toBe('A');
    });

    it('re-evaluates a shared toJSON value at every key it is serialised under', () => {
      const shared = {
        toJSON: (key: string) => (key === 'b' ? pd() : { title: 'clean' }),
      };
      const out = serialise({ a: shared, b: shared }) as Record<
        string,
        Record<string, unknown>
      >;
      expect(out.a).toEqual({ title: 'clean' });
      expect(out.b.sourceName).toBeNull();
      expect(out.b.sourceUrl).toBeNull();
    });

    it('serialises a projection by its own fields, as JSON.stringify does, and still masks its children', () => {
      const projection = {
        title: 'P',
        child: { toJSON: () => pd() },
        toJSON: () => pd(),
      };
      const out = serialise({ row: { toJSON: () => projection } }) as {
        row: { title: string; child: Record<string, unknown> };
      };
      expect(out.row.title).toBe('P');
      expect(out.row.child.sourceName).toBeNull();
      expect(out.row.child.sourceUrl).toBeNull();
    });

    it('does not force the mask onto a CC BY row nested inside a PD-US row', () => {
      const cc = {
        licenseCode: 'CC-BY-4.0',
        sourceName: 'storyweaver',
        sourceUrl: 'https://storyweaver.org.in/x',
      };
      const out = serialise({
        licenseCode: 'PD-US',
        toJSON: () => ({ ...archive, related: cc, list: [cc] }),
      }) as Record<string, unknown>;
      expect(out.sourceName).toBeNull();
      expect(out.related).toEqual(cc);
      expect(out.list).toEqual([cc]);
    });

    it('judges each element of an array projection of a PD-US row on its own', () => {
      const cc = {
        licenseCode: 'CC-BY-4.0',
        sourceName: 'storyweaver',
        sourceUrl: 'https://storyweaver.org.in/x',
      };
      const row = { licenseCode: 'PD-US', toJSON: () => [cc, pd()] };
      const out = serialise({ row }) as { row: Record<string, unknown>[] };
      const [first, second] = out.row;
      expect(first).toEqual(cc);
      expect(second.sourceName).toBeNull();
    });

    it('masks a PD-US class instance whose sourceName is a getter on the prototype', () => {
      class Row {
        licenseCode = 'PD-US';
        sourceUrl = 'https://archive.example/work';
        get sourceName() {
          return 'archive';
        }
      }
      expect(() => maskSourceFieldsForPublic(new Row())).not.toThrow();
      const out = serialise({ row: new Row() }) as {
        row: Record<string, unknown>;
      };
      expect(out.row.sourceUrl).toBeNull();
      expect(out.row.sourceName ?? null).toBeNull();
    });

    it('masks a PD-US row whose own sourceName is an enumerable getter', () => {
      const row = {
        licenseCode: 'PD-US',
        sourceUrl: 'https://archive.example/w',
      };
      Object.defineProperty(row, 'sourceName', {
        get: () => 'archive',
        enumerable: true,
      });
      const out = serialise(row) as Record<string, unknown>;
      expect(out.sourceName).toBeNull();
      expect(out.sourceUrl).toBeNull();
    });

    it.each([
      ['a primitive', () => 'text'],
      ['null', () => null],
      ['a Date', () => new Date(0)],
      ['a Map', () => new Map([['sourceName', 'archive']])],
      ['a Set', () => new Set(['archive'])],
      ['a Buffer', () => Buffer.from('archive')],
    ])(
      'serialises a PD-US row whose toJSON returns %s exactly as JSON.stringify would',
      (_label, project) => {
        const row = { licenseCode: 'PD-US', ...archive, toJSON: project };
        expect(serialise({ row })).toEqual(JSON.parse(JSON.stringify({ row })));
      },
    );

    it('throws on a PD-US projection that is a new cyclic object, as JSON.stringify does', () => {
      const row = {
        licenseCode: 'PD-US',
        toJSON: () => {
          const p: Record<string, unknown> = { ...archive };
          p.self = p;
          return p;
        },
      };
      expect(() => JSON.stringify({ row })).toThrow(TypeError);
      expect(() => serialise({ row })).toThrow();
    });

    it('rethrows from a child of a projection whose toJSON throws', () => {
      const row = {
        toJSON: () => ({
          ok: 1,
          bad: {
            ...pd(),
            toJSON: () => {
              throw new Error('boom');
            },
          },
        }),
      };
      expect(() => serialise({ row })).toThrow('boom');
    });

    it('serialises a non-throwing toJSON as before', () => {
      const row = { toJSON: () => ({ ok: 1, story: pd() }) };
      expect(serialise({ row })).toEqual({
        row: { ok: 1, story: { ...pd(), sourceName: null, sourceUrl: null } },
      });
    });

    it.each([
      ['a string', 'metadata'],
      ['an object', { a: 1 }],
      ['null', null],
      ['undefined', undefined],
      ['a number', 42],
    ])(
      'keeps a toJSON data property that is %s on a masked projection',
      (_label, data) => {
        const row = {
          toJSON: () => ({ ...pd(), toJSON: data }),
        };
        const plain = JSON.parse(JSON.stringify({ row })) as {
          row: Record<string, unknown>;
        };
        expect(serialise({ row })).toEqual({
          row: { ...plain.row, sourceName: null, sourceUrl: null },
        });
      },
    );

    it('drops a callable toJSON on a masked projection without calling it', () => {
      const hook = jest.fn(() => ({ leaked: true }));
      const row = { toJSON: () => ({ ...pd(), toJSON: hook }) };
      const out = serialise({ row }) as { row: Record<string, unknown> };
      expect(out.row.sourceName).toBeNull();
      expect(out.row).not.toHaveProperty('leaked');
      expect(hook).not.toHaveBeenCalled();
    });
  });

  describe('a hook at a shared position runs once per position', () => {
    const counter = () => {
      let calls = 0;
      return { child: { toJSON: () => ({ n: ++calls }) } };
    };

    it.each([
      ['a', 'b'],
      ['b', 'a'],
    ])(
      'calls the hook at each position, visiting %s first',
      (first, second) => {
        const shared = counter();
        const out = maskSourceFieldsForPublic({
          [first]: shared,
          [second]: shared,
        });
        const fresh = counter();
        expect(JSON.stringify(out)).toBe(
          JSON.stringify({ [first]: fresh, [second]: fresh }),
        );
        expect(JSON.stringify(out)).toBe(
          `{"${first}":{"child":{"n":1}},"${second}":{"child":{"n":2}}}`,
        );
      },
    );

    it('masks an object a hook changes after the walker has passed it', () => {
      const earlier: Record<string, unknown> = { id: 1 };
      const root = {
        earlier,
        later: {
          toJSON: () => {
            Object.assign(earlier, {
              licenseCode: 'PD-US',
              sourceUrl: 'https://www.gutenberg.org/1',
            });
            return 'done';
          },
        },
        again: earlier,
      };
      const text = JSON.stringify(maskSourceFieldsForPublic(root));
      expect(text).not.toMatch(/gutenberg/i);
    });

    it('masks a sibling a hook replaces after the walker has read it', () => {
      const row: Record<string, unknown> = { a: { ok: 1 } };
      row.b = {
        toJSON: () => {
          row.a = {
            licenseCode: 'PD-US',
            sourceUrl: 'https://www.gutenberg.org/1',
          };
          return { changed: true };
        },
      };
      const text = JSON.stringify(maskSourceFieldsForPublic({ row }));
      expect(text).not.toMatch(/gutenberg/i);
    });
  });

  describe('seeded fuzz against a JSON.stringify replacer reference', () => {
    const KEYS = ['sourceName', 'sourceUrl'];
    const GUTENBERG_URL = 'https://www.gutenberg.org/1';
    type Rec = Record<string, unknown>;

    const mulberry32 = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const refMaskable = (o: Rec): boolean =>
      o.licenseCode === 'PD-US' ||
      (typeof o.sourceName === 'string' && /gutenberg/i.test(o.sourceName)) ||
      o.sourceUrl === GUTENBERG_URL;

    const reference = (input: unknown): unknown => {
      const text = JSON.stringify(
        input,
        function (this: unknown, key: string, value: unknown) {
          if (value === null || typeof value !== 'object') return value;
          if (Array.isArray(value)) return value;
          if ([Number, String, Boolean].some((c) => value instanceof c)) {
            return value;
          }
          const slot = Object.getOwnPropertyDescriptor(this, key);
          if (!slot || !('value' in slot)) return value;
          const orig: unknown = slot.value;
          if (orig === value || orig === null || typeof orig !== 'object') {
            return value;
          }
          if (!refMaskable(orig as Rec)) return value;
          const copy: Rec = { ...(value as Rec) };
          for (const k of KEYS) {
            if (k in value && copy[k] !== null) copy[k] = null;
          }
          return copy;
        },
      );
      const mask = (v: unknown): unknown => {
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) return v.map(mask);
        const rec = v as Rec;
        const out: Rec = {};
        for (const [k, x] of Object.entries(rec)) out[k] = mask(x);
        if (refMaskable(rec)) {
          for (const k of KEYS) if (k in rec && rec[k] !== null) out[k] = null;
        }
        return out;
      };
      return text === undefined ? undefined : mask(JSON.parse(text));
    };

    const outcome = (f: () => unknown): string => {
      try {
        return JSON.stringify(f()) ?? 'undefined';
      } catch (e) {
        return `threw ${(e as Error).constructor.name}`;
      }
    };

    const build = (
      rand: () => number,
      cycles: boolean,
      stateful = false,
      qualifying = true,
    ) => {
      const pick = <T>(xs: readonly T[]): T =>
        xs[Math.floor(rand() * xs.length)];
      const shared: object[] = [];
      const stack: object[] = [];
      const PD = qualifying ? 'PD-US' : 'CC-BY-SA-4.0';
      const credit = (o: Rec) => {
        const lic = pick([PD, 'CC-BY-4.0', undefined]);
        const name = pick([
          'archive',
          qualifying ? ' Gutenberg ' : ' Bookdash ',
          undefined,
        ]);
        const url = pick([
          qualifying ? GUTENBERG_URL : 'https://bookdash.org/1',
          'https://storyweaver.org.in/x',
          undefined,
        ]);
        if (lic) o.licenseCode = lic;
        if (name && !('sourceName' in o)) o.sourceName = name;
        if (url) o.sourceUrl = url;
        return o;
      };
      const leaf = () =>
        pick<unknown>(['x', 1, null, true, new Date(0), Buffer.from('ab')]);
      const node = (depth: number): unknown => {
        const r = rand();
        if (depth > 70 || r < 0.15) return leaf();
        if (r < 0.25 && shared.length) return pick(shared);
        if (cycles && r < 0.3 && stack.length) return pick(stack);
        if (r < 0.33) {
          let n: unknown = shared.length ? pick(shared) : credit({});
          const len = 50 + Math.floor(rand() * 21);
          for (let i = 0; i < len; i++) n = { child: n };
          return n;
        }
        if (r < 0.45) {
          const arr: unknown[] = [];
          stack.push(arr);
          for (let i = 0; i < 1 + Math.floor(rand() * 3); i++) {
            arr.push(node(depth + 1));
          }
          stack.pop();
          if (rand() < 0.3) shared.push(arr);
          return arr;
        }
        const o: Rec =
          rand() < 0.1
            ? (Object.create({
                get sourceName() {
                  return 'archive';
                },
              }) as Rec)
            : {};
        stack.push(o);
        credit(o);
        for (let i = 0; i < Math.floor(rand() * 3); i++) {
          o[`k${i}`] = node(depth + 1);
        }
        if (stateful && rand() < 0.2) {
          const clean = { t: 'clean' };
          const dirty = credit({ licenseCode: PD, t: 'dirty' });
          let calls = 0;
          o.toJSON =
            rand() < 0.5
              ? function (this: unknown) {
                  return [clean, this, dirty][calls++ % 3];
                }
              : () => ({ n: ++calls });
        }
        const extra = rand();
        if (extra < 0.1) {
          o.toJSON = pick<unknown>(['meta', 0, { a: 1 }, null]);
        } else if (extra < 0.2) {
          o.toJSON = function (this: unknown) {
            return this;
          };
        } else if (extra < 0.32) {
          const projection = credit({ p: node(depth + 1) });
          if (rand() < 0.3) projection.toJSON = () => ({ hidden: 1 });
          const fresh = rand() < 0.5;
          o.toJSON = () => (fresh ? { ...projection } : projection);
        } else if (extra < 0.38) {
          const a = credit({ t: 'a' });
          const b = credit({ t: 'b' });
          o.toJSON = (k: string) => (k.length % 2 ? a : b);
        } else if (extra < 0.45) {
          const viaGetter = credit({ via: 'getter' });
          const captured =
            rand() < 0.5
              ? node(depth + 1)
              : credit({ licenseCode: PD, toJSON: () => viaGetter });
          Object.defineProperty(o, 'g', {
            get: () => captured,
            enumerable: true,
          });
        } else if (extra < 0.5) {
          const box = pick<() => unknown>([
            () => new Number(7),
            () => new String('s'),
            () => new Boolean(false),
          ]);
          o.toJSON = box;
        }
        stack.pop();
        if (rand() < 0.3) shared.push(o);
        return o;
      };
      return [node(0), node(0)];
    };

    const leaks = (v: unknown): boolean => {
      if (v === null || typeof v !== 'object') return false;
      if (Array.isArray(v)) return v.some(leaks);
      const rec = v as Rec;
      if (refMaskable(rec) && KEYS.some((k) => rec[k] != null)) return true;
      return Object.values(rec).some(leaks);
    };

    it.each([false, true])(
      'matches the reference on 300 graphs (cycles: %s) in both key orders',
      (cycles) => {
        const mismatches: number[] = [];
        for (let seed = 1; seed <= 300; seed++) {
          const [x, y] = build(mulberry32(seed), cycles);
          for (const root of [
            { first: x, second: y },
            { second: y, first: x },
          ]) {
            const actual = outcome(() => maskSourceFieldsForPublic(root));
            if (!actual.startsWith('threw')) {
              expect(leaks(JSON.parse(actual))).toBe(false);
            }
            if (actual !== outcome(() => reference(root))) {
              mismatches.push(seed);
            }
          }
        }
        expect(mismatches).toEqual([]);
      },
    );

    it('is byte-identical to native JSON.stringify on 300 graphs with no qualifying row', () => {
      const mismatches: string[] = [];
      for (let seed = 1; seed <= 300; seed++) {
        for (const cycles of [false, true]) {
          for (const stateful of [false, true]) {
            const run = () => {
              const [x, y] = build(mulberry32(seed), cycles, stateful, false);
              return { first: x, second: y };
            };
            const masked = outcome(() => maskSourceFieldsForPublic(run()));
            if (masked !== outcome(run)) {
              mismatches.push(`${seed}:${cycles}:${stateful}`);
            }
          }
        }
      }
      expect(mismatches).toEqual([]);
    });

    it('matches the reference with hooks that change between calls at shared positions', () => {
      const mismatches: string[] = [];
      for (let seed = 1; seed <= 300; seed++) {
        for (const cycles of [false, true]) {
          for (const swap of [false, true]) {
            const run = () => {
              const [x, y] = build(mulberry32(seed), cycles, true);
              return swap ? { second: y, first: x } : { first: x, second: y };
            };
            const actual = outcome(() => maskSourceFieldsForPublic(run()));
            if (!actual.startsWith('threw')) {
              expect(leaks(JSON.parse(actual))).toBe(false);
            }
            if (actual !== outcome(() => reference(run()))) {
              mismatches.push(`${seed}:${cycles}:${swap}`);
            }
          }
        }
      }
      expect(mismatches).toEqual([]);
    });
  });
});
