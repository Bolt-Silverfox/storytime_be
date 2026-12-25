import { isUtf8 } from 'buffer';
import * as fs from 'fs';
import * as path from 'path';

export type GutenbergFetchResult =
  | {
      status: 200;
      text: string;
      sourceUrl?: string | null;
      lastModified?: string | null;
    }
  | { status: 404 };

// Reads an official mirror or local copy only; never scrape gutenberg.org.
export interface GutenbergSource {
  fetch(id: string, signal: AbortSignal): Promise<GutenbergFetchResult>;
}

export const MAX_WORK_BYTES = 8 * 1024 * 1024;
const ID = /^\d{1,7}$/;

const tooBig = (id: string) =>
  new Error(`Work ${id} exceeds ${MAX_WORK_BYTES} bytes`);

const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

const nullIfAbsent = (e: NodeJS.ErrnoException): null => {
  if (e.code !== undefined && ABSENT.has(e.code)) return null;
  throw e;
};

const nullIfNotRegular = (e: NodeJS.ErrnoException): null =>
  e.code === 'ENXIO' ? null : nullIfAbsent(e);

const throwIfAborted = (signal: AbortSignal) => {
  if (signal.aborted) throw new Error('Fetch aborted');
};

const DECLARED: Record<string, 'utf8' | 'latin1' | 'ascii'> = {
  'utf-8': 'utf8',
  utf8: 'utf8',
  'iso-8859-1': 'latin1',
  'iso-latin-1': 'latin1',
  'latin-1': 'latin1',
  latin1: 'latin1',
  ascii: 'ascii',
  'us-ascii': 'ascii',
};
const DECLARATION = /^character set encoding:/im;
const MAX_DECLARATION_CHARS = 32;
const START_MARKER = /^\*\*\*[ \t]*START OF/im;
const NON_ASCII_BYTE = /[\x80-\xff]/;
const NOT_LATIN1 = /[\x80-\x9f]|[\xc2\xc3][\xa0-\xbf]/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function declaredEncoding(head: string): string | undefined {
  const m = DECLARATION.exec(head);
  if (!m) return undefined;
  const from = m.index + m[0].length;
  const window = head.slice(from, from + MAX_DECLARATION_CHARS + 1);
  const lineEnd = window.search(/[\r\n]/);
  const value = lineEnd === -1 ? window : window.slice(0, lineEnd);
  return value.length > MAX_DECLARATION_CHARS ? '' : value.trim().toLowerCase();
}

function decodeStrict(
  bytes: Buffer,
  encoding: 'utf8' | 'latin1',
): string | null {
  const bytewise = bytes.toString('latin1');
  if (!NON_ASCII_BYTE.test(bytewise)) return bytewise;
  const start = bytewise.search(START_MARKER);
  const head = start === -1 ? bytewise : bytewise.slice(0, start);
  const declared = declaredEncoding(head);
  if (declared !== undefined && DECLARED[declared] !== encoding) return null;
  if (encoding === 'latin1') {
    return NOT_LATIN1.test(bytewise) || isUtf8(bytes) ? null : bytewise;
  }
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

export function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export class FilesystemGutenbergSource implements GutenbergSource {
  private readonly root: string;

  constructor(dir: string) {
    let real: string;
    try {
      real = fs.realpathSync(dir);
      if (!fs.statSync(real).isDirectory()) throw new Error('x');
    } catch {
      throw new Error(`Source path is not a readable directory: ${dir}`);
    }
    this.root = real;
  }

  private candidates(
    id: string,
  ): { file: string; encoding: 'utf8' | 'latin1' }[] {
    const nested =
      id.length === 1 ? ['0', id] : [...id.slice(0, -1).split(''), id];
    const dirs = [
      this.root,
      path.join(this.root, id),
      path.join(this.root, ...nested),
      path.join(this.root, 'cache', 'epub', id),
    ];
    const names: [string, 'utf8' | 'latin1'][] = [
      [`${id}-0.txt`, 'utf8'],
      [`${id}.txt`, 'utf8'],
      [`pg${id}.txt`, 'utf8'],
      [`${id}-8.txt`, 'latin1'],
    ];
    return dirs.flatMap((d) =>
      names.map(([n, encoding]) => ({ file: path.join(d, n), encoding })),
    );
  }

  async fetch(id: string, signal: AbortSignal): Promise<GutenbergFetchResult> {
    if (!ID.test(id)) throw new Error(`Invalid ebook id: ${id}`);
    for (const c of this.candidates(id)) {
      throwIfAborted(signal);
      const real = await fs.promises.realpath(c.file).catch(nullIfAbsent);
      if (real === null || !isInsideRoot(this.root, real)) continue;
      const handle = await fs.promises
        .open(
          real,
          fs.constants.O_RDONLY |
            fs.constants.O_NONBLOCK |
            fs.constants.O_NOFOLLOW,
        )
        .catch(nullIfNotRegular);
      if (handle === null) continue;
      try {
        const st = await handle.stat();
        if (!st.isFile()) continue;
        if (st.size > MAX_WORK_BYTES) throw tooBig(id);
        const buf = Buffer.allocUnsafe(MAX_WORK_BYTES + 1);
        let len = 0;
        while (len < buf.length) {
          throwIfAborted(signal);
          const { bytesRead } = await handle.read(
            buf,
            len,
            buf.length - len,
            null,
          );
          if (bytesRead === 0) break;
          len += bytesRead;
        }
        if (len > MAX_WORK_BYTES) throw tooBig(id);
        throwIfAborted(signal);
        const text = decodeStrict(buf.subarray(0, len), c.encoding);
        if (text === null) continue;
        return {
          status: 200,
          text,
          sourceUrl: null,
          lastModified: st.mtime.toISOString(),
        };
      } finally {
        await handle.close();
      }
    }
    throwIfAborted(signal);
    return { status: 404 };
  }
}
