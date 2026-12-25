import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  FilesystemGutenbergSource,
  MAX_WORK_BYTES,
  isInsideRoot,
} from './gutenberg-source';

describe('FilesystemGutenbergSource', () => {
  let dir: string;
  const signal = new AbortController().signal;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsrc-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads a flat <id>-0.txt as utf8', async () => {
    fs.writeFileSync(path.join(dir, '123-0.txt'), 'café', 'utf8');
    const r = await new FilesystemGutenbergSource(dir).fetch('123', signal);
    expect(r).toMatchObject({ status: 200, text: 'café' });
  });

  it('reads the rsync mirror layout (digits as directories)', async () => {
    fs.mkdirSync(path.join(dir, '1', '2', '3', '1234'), { recursive: true });
    fs.writeFileSync(path.join(dir, '1/2/3/1234/1234-0.txt'), 'mirror');
    const r = await new FilesystemGutenbergSource(dir).fetch('1234', signal);
    expect(r).toMatchObject({ status: 200, text: 'mirror' });
  });

  it('decodes -8 files as latin1', async () => {
    fs.writeFileSync(path.join(dir, '55-8.txt'), Buffer.from([0x63, 0xe9]));
    const r = await new FilesystemGutenbergSource(dir).fetch('55', signal);
    expect(r).toMatchObject({ status: 200, text: 'cé' });
  });

  const header = (encoding: string) =>
    Buffer.from(
      `Title: T\r\nCharacter set encoding: ${encoding}\r\n\r\n*** START OF THE EBOOK T ***\r\n`,
      'latin1',
    );
  const work = (...parts: (Buffer | number[] | string)[]) =>
    Buffer.concat(
      parts.map((p) =>
        Buffer.isBuffer(p)
          ? p
          : Array.isArray(p)
            ? Buffer.from(p)
            : Buffer.from(p, 'latin1'),
      ),
    );
  const CAFE_UTF8 = [0x63, 0x61, 0x66, 0xc3, 0xa9];
  const CAFE_LATIN1 = [0x63, 0x61, 0x66, 0xe9];

  it.each([
    ['UTF-8 bytes in a -8 (Latin-1) file', '5-8.txt', work(CAFE_UTF8)],
    ['invalid UTF-8 in a -0 file', '5-0.txt', work(CAFE_LATIN1)],
    ['invalid UTF-8 in a plain .txt file', '5.txt', work(CAFE_LATIN1)],
    ['invalid UTF-8 in a pg .txt file', 'pg5.txt', work(CAFE_LATIN1)],
    [
      'a Windows-1252 quote in a -8 file',
      '5-8.txt',
      work([0x93, 0x68, 0x69, 0x94]),
    ],
    [
      'Latin-1 bytes in a -8 file that declares UTF-8',
      '5-8.txt',
      work(header('UTF-8'), CAFE_LATIN1),
    ],
    [
      'UTF-8 text in a -0 file that declares ASCII',
      '5-0.txt',
      work(header('ASCII'), CAFE_UTF8),
    ],
    [
      'non-ASCII text in a file that declares an unsupported encoding',
      '5-8.txt',
      work(header('ISO-8859-15'), CAFE_LATIN1),
    ],
  ])('reports 404, not garbled text, for %s', async (_n, file, bytes) => {
    fs.writeFileSync(path.join(dir, file), bytes);
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toEqual({ status: 404 });
  });

  it.each([
    [
      'UTF-8 accented text with one stray byte',
      work('Caf', [0xc3, 0xa9, 0x20], 'na', [0xc3, 0xaf], 've ', [0xe9]),
    ],
    [
      'a UTF-8 curly quote with one stray byte',
      work('it', [0xe2, 0x80, 0x99], 's ', [0xe9]),
    ],
    [
      'a UTF-8 em dash with one stray byte',
      work('so', [0xe2, 0x80, 0x94], 'so ', [0xe9]),
    ],
  ])('reports 404 for a -8 (Latin-1) file holding %s', async (_n, bytes) => {
    fs.writeFileSync(path.join(dir, '5-8.txt'), bytes);
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toEqual({ status: 404 });
  });

  it('reads genuine Latin-1 accented text from a -8 file', async () => {
    const text = 'café naïve Ångström\r\nSÃ\r\nÂge ÿ ½ «ok»';
    fs.writeFileSync(path.join(dir, '5-8.txt'), Buffer.from(text, 'latin1'));
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toMatchObject({ status: 200, text });
  });

  it('skips a candidate that does not decode and reads the next one', async () => {
    fs.writeFileSync(path.join(dir, '5-0.txt'), work(CAFE_LATIN1));
    fs.writeFileSync(path.join(dir, '5-8.txt'), work(CAFE_LATIN1));
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toMatchObject({ status: 200, text: 'café' });
  });

  it.each([
    [
      'a -8 file that declares ISO-8859-1',
      '5-8.txt',
      work(header('ISO-8859-1'), CAFE_LATIN1),
      'café',
    ],
    [
      'a -0 file that declares UTF-8',
      '5-0.txt',
      work(header('UTF-8'), CAFE_UTF8),
      'café',
    ],
    [
      'an ASCII-only -8 file that declares ASCII',
      '5-8.txt',
      work(header('ASCII'), 'cafe'),
      'cafe',
    ],
  ])('reads %s', async (_n, file, bytes, ending) => {
    fs.writeFileSync(path.join(dir, file), bytes);
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toMatchObject({ status: 200 });
    expect(r.status === 200 && r.text.endsWith(`***\r\n${ending}`)).toBe(true);
  });

  it('refuses a declaration padded with 200,000 spaces without stalling', async () => {
    fs.writeFileSync(
      path.join(dir, '5-0.txt'),
      work(`Character set encoding: X${' '.repeat(200_000)}Y\r\n`, CAFE_UTF8),
    );
    const started = performance.now();
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toEqual({ status: 404 });
    expect(performance.now() - started).toBeLessThan(1000);
  }, 120_000);

  it('reads a declaration with trailing spaces and tabs', async () => {
    fs.writeFileSync(
      path.join(dir, '5-0.txt'),
      work(header('UTF-8 \t '), CAFE_UTF8),
    );
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toMatchObject({ status: 200 });
  });

  it('reads a declaration followed by another header line', async () => {
    fs.writeFileSync(
      path.join(dir, '5-0.txt'),
      work(
        'Character set encoding: UTF-8\r\nLanguage: English\r\n\r\n*** START OF THE EBOOK T ***\r\n',
        CAFE_UTF8,
      ),
    );
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toMatchObject({ status: 200 });
  });

  it('refuses a declaration line longer than any encoding name', async () => {
    fs.writeFileSync(
      path.join(dir, '5-0.txt'),
      work(header(`UTF-8${' '.repeat(100)}`), CAFE_UTF8),
    );
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toEqual({ status: 404 });
  });

  it('ignores an encoding line that appears after the start marker', async () => {
    fs.writeFileSync(
      path.join(dir, '5-0.txt'),
      work(
        '*** START OF THE EBOOK T ***\r\nCharacter set encoding: ASCII\r\n',
        CAFE_UTF8,
      ),
    );
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toMatchObject({ status: 200 });
  });

  it('keeps a UTF-8 byte order mark for the text cleaner to strip', async () => {
    fs.writeFileSync(
      path.join(dir, '5-0.txt'),
      work([0xef, 0xbb, 0xbf], CAFE_UTF8),
    );
    const r = await new FilesystemGutenbergSource(dir).fetch('5', signal);
    expect(r).toMatchObject({ status: 200, text: '\ufeffcafé' });
  });

  it('returns 404 when the work is not in the directory', async () => {
    const r = await new FilesystemGutenbergSource(dir).fetch('999', signal);
    expect(r.status).toBe(404);
  });

  it('rejects ids that are not plain digits (no path traversal)', async () => {
    const s = new FilesystemGutenbergSource(dir);
    await expect(s.fetch('../etc/passwd', signal)).rejects.toThrow(/id/i);
    await expect(s.fetch('12/34', signal)).rejects.toThrow(/id/i);
  });

  it('honours an aborted signal', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      new FilesystemGutenbergSource(dir).fetch('1', ac.signal),
    ).rejects.toThrow(/abort/i);
  });

  const wrapReads = (
    onRead: (result: fs.promises.FileReadResult<Buffer>) => void,
    maxBytes = Infinity,
  ) => {
    const realOpen = fs.promises.open.bind(fs.promises);
    return jest
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (...args: Parameters<typeof realOpen>) => {
        const handle = await realOpen(...args);
        const realRead = handle.read.bind(handle);
        handle.read = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number | null,
        ) => {
          const result: fs.promises.FileReadResult<Buffer> = await realRead(
            buffer,
            offset,
            Math.min(length, maxBytes),
            position,
          );
          onRead(result);
          return result;
        }) as typeof handle.read;
        return handle;
      });
  };

  it('lets the event loop run while the work is being read', async () => {
    fs.writeFileSync(path.join(dir, '123-0.txt'), 'story');
    let ticked = false;
    let scheduled = false;
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = jest
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (...args: Parameters<typeof realOpen>) => {
        const handle = await realOpen(...args);
        const realRead = handle.read.bind(handle);
        handle.read = ((...readArgs: Parameters<typeof realRead>) => {
          if (!scheduled) {
            scheduled = true;
            setImmediate(() => {
              ticked = true;
            });
          }
          return realRead(...readArgs);
        }) as typeof handle.read;
        return handle;
      });
    try {
      const r = await new FilesystemGutenbergSource(dir).fetch('123', signal);
      expect(r).toMatchObject({ status: 200, text: 'story' });
      expect(ticked).toBe(true);
    } finally {
      open.mockRestore();
    }
  });

  it('starts no further read once the signal aborts during a read', async () => {
    fs.writeFileSync(path.join(dir, '123-0.txt'), 'story');
    const ac = new AbortController();
    let reads = 0;
    const open = wrapReads(() => {
      reads += 1;
      ac.abort();
    }, 2);
    try {
      await expect(
        new FilesystemGutenbergSource(dir).fetch('123', ac.signal),
      ).rejects.toThrow(/abort/i);
      expect(reads).toBe(1);
    } finally {
      open.mockRestore();
    }
  });

  it('rejects when the signal aborts during the read that reaches end of file', async () => {
    fs.writeFileSync(path.join(dir, '123-0.txt'), 'story');
    const ac = new AbortController();
    const open = wrapReads(({ bytesRead }) => {
      if (bytesRead === 0) ac.abort();
    });
    try {
      await expect(
        new FilesystemGutenbergSource(dir).fetch('123', ac.signal),
      ).rejects.toThrow(/abort/i);
    } finally {
      open.mockRestore();
    }
  });

  const countRealpaths = (onCall: (n: number) => void) => {
    const realRealpath = fs.promises.realpath.bind(fs.promises);
    let calls = 0;
    const spy = jest
      .spyOn(fs.promises, 'realpath')
      .mockImplementation((...args: Parameters<typeof realRealpath>) => {
        calls += 1;
        onCall(calls);
        return realRealpath(...args);
      });
    return { spy, calls: () => calls };
  };

  it('looks at no further candidate once the signal aborts', async () => {
    const ac = new AbortController();
    const { spy, calls } = countRealpaths(() => ac.abort());
    try {
      await expect(
        new FilesystemGutenbergSource(dir).fetch('123', ac.signal),
      ).rejects.toThrow(/abort/i);
      expect(calls()).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects rather than reporting 404 when the signal aborts on the last candidate', async () => {
    const source = new FilesystemGutenbergSource(dir);
    const counted = countRealpaths(() => undefined);
    let total: number;
    try {
      await expect(source.fetch('123', signal)).resolves.toEqual({
        status: 404,
      });
      total = counted.calls();
    } finally {
      counted.spy.mockRestore();
    }
    const ac = new AbortController();
    const { spy } = countRealpaths((n) => {
      if (n === total) ac.abort();
    });
    try {
      await expect(source.fetch('123', ac.signal)).rejects.toThrow(/abort/i);
    } finally {
      spy.mockRestore();
    }
  });

  it('reports an unreadable work as an error, not as missing', async () => {
    fs.writeFileSync(path.join(dir, '123-0.txt'), 'story');
    const denied = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });
    const open = jest.spyOn(fs.promises, 'open').mockRejectedValue(denied);
    try {
      await expect(
        new FilesystemGutenbergSource(dir).fetch('123', signal),
      ).rejects.toThrow(/EACCES/);
    } finally {
      open.mockRestore();
    }
  });

  it('skips a candidate that cannot be opened as a regular file (ENXIO) and reads the next', async () => {
    fs.writeFileSync(path.join(dir, '123-0.txt'), 'socket');
    fs.writeFileSync(path.join(dir, '123.txt'), 'story');
    const noDevice = Object.assign(
      new Error('ENXIO: no such device or address'),
      { code: 'ENXIO' },
    );
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = jest
      .spyOn(fs.promises, 'open')
      .mockImplementation((...args: Parameters<typeof realOpen>) =>
        path.basename(String(args[0])) === '123-0.txt'
          ? Promise.reject(noDevice)
          : realOpen(...args),
      );
    try {
      const r = await new FilesystemGutenbergSource(dir).fetch('123', signal);
      expect(r).toMatchObject({ status: 200, text: 'story' });
    } finally {
      open.mockRestore();
    }
  });

  it('does not follow a symlink swapped in after the containment check', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gout-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
      const link = path.join(dir, '123-0.txt');
      fs.symlinkSync(path.join(outside, 'secret.txt'), link);
      const realpath = jest
        .spyOn(fs.promises, 'realpath')
        .mockImplementation((p) =>
          Promise.resolve(path.resolve(String(p)) === link ? link : String(p)),
        );
      try {
        const r = await new FilesystemGutenbergSource(dir).fetch('123', signal);
        expect(r).toEqual({ status: 404 });
      } finally {
        realpath.mockRestore();
      }
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('does not follow a symlink that points outside the root', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gout-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
      fs.symlinkSync(
        path.join(outside, 'secret.txt'),
        path.join(dir, '123-0.txt'),
      );
      const r = await new FilesystemGutenbergSource(dir).fetch('123', signal);
      expect(r).toEqual({ status: 404 });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a file larger than the cap without reading it', async () => {
    fs.writeFileSync(path.join(dir, '7-0.txt'), '');
    fs.truncateSync(path.join(dir, '7-0.txt'), MAX_WORK_BYTES + 1);
    let reads = 0;
    const open = wrapReads(() => {
      reads += 1;
    });
    try {
      await expect(
        new FilesystemGutenbergSource(dir).fetch('7', signal),
      ).rejects.toThrow(/exceeds/);
      expect(reads).toBe(0);
    } finally {
      open.mockRestore();
    }
  });

  it('refuses a missing or non-directory root', () => {
    expect(() => new FilesystemGutenbergSource('/definitely/not/here')).toThrow(
      /directory/i,
    );
  });

  it('skips a named pipe instead of blocking on it', () => {
    execFileSync('mkfifo', [path.join(dir, '9-0.txt')]);
    const script = `
      const { FilesystemGutenbergSource } = require(process.env.SOURCE_MODULE);
      new FilesystemGutenbergSource(process.env.SOURCE_DIR)
        .fetch('9', new AbortController().signal)
        .then((r) => console.log(JSON.stringify(r)));
    `;
    const r = spawnSync(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-e', script],
      {
        timeout: 5000,
        encoding: 'utf8',
        env: {
          ...process.env,
          SOURCE_MODULE: path.resolve(__dirname, 'gutenberg-source'),
          SOURCE_DIR: dir,
        },
      },
    );
    expect({
      signal: r.signal,
      status: r.status,
      out: r.stdout.trim(),
    }).toEqual({ signal: null, status: 0, out: '{"status":404}' });
  }, 15000);

  it('refuses a file that grew past the cap after it was measured', async () => {
    const file = path.join(dir, '8-0.txt');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, MAX_WORK_BYTES + 10);
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = jest
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (...args: Parameters<typeof realOpen>) => {
        const handle = await realOpen(...args);
        const realStat: fs.Stats = await handle.stat();
        handle.stat = (() =>
          Promise.resolve(
            Object.assign(Object.create(realStat) as object, {
              size: 10,
            }),
          )) as typeof handle.stat;
        return handle;
      });
    try {
      await expect(
        new FilesystemGutenbergSource(dir).fetch('8', signal),
      ).rejects.toThrow(/exceeds/);
      expect(open).toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });
});

describe('isInsideRoot', () => {
  it.each([
    ['/', '/a/b', true],
    ['/r', '/r/a', true],
    ['/r', '/rx/a', false],
    ['/r', '/r', false],
    ['/r/s', '/r/x', false],
    ['/r', '/other', false],
  ])('root %s, path %s -> %s', (root, p, expected) => {
    expect(isInsideRoot(root, p)).toBe(expected);
  });
});
