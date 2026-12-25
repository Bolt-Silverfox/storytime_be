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

  private candidates(id: string): { file: string; latin1: boolean }[] {
    const nested =
      id.length === 1 ? ['0', id] : [...id.slice(0, -1).split(''), id];
    const dirs = [
      this.root,
      path.join(this.root, id),
      path.join(this.root, ...nested),
      path.join(this.root, 'cache', 'epub', id),
    ];
    const names: [string, boolean][] = [
      [`${id}-0.txt`, false],
      [`${id}.txt`, false],
      [`pg${id}.txt`, false],
      [`${id}-8.txt`, true],
    ];
    return dirs.flatMap((d) =>
      names.map(([n, latin1]) => ({ file: path.join(d, n), latin1 })),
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
        return {
          status: 200,
          text: buf.toString(c.latin1 ? 'latin1' : 'utf8', 0, len),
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
