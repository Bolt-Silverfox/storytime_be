const MASKED_KEYS = ['sourceName', 'sourceUrl'] as const;

const GUTENBERG_DOMAINS = [
  'gutenberg.org',
  'gutenberg.net',
  'gutenberg.net.au',
  'gutenberg.ca',
  'projectgutenberg.org',
  'pglaf.org',
  'readingroo.ms',
];

const GUTENBERG_MIRROR_PATHS = new Map([
  ['mirrors.xmission.com', '/gutenberg/'],
  ['ftp.ibiblio.org', '/pub/docs/books/gutenberg/'],
  ['mirror.csclub.uwaterloo.ca', '/gutenberg/'],
]);

const isGutenbergHost = (host: string): boolean =>
  GUTENBERG_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));

function parseSourceUrl(raw: string): URL | null {
  const url = raw.trim();
  if (/^\/(?![/\\])/.test(url)) return null;
  const parsed = URL.parse(url);
  return parsed?.hostname ? parsed : URL.parse(`https://${url}`);
}

function isGutenbergUrl(raw: string): boolean {
  // Fails open: a value that does not parse to a host cannot be shown to be Gutenberg.
  const u = parseSourceUrl(raw);
  if (!u) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const mirrorPath = GUTENBERG_MIRROR_PATHS.get(host);
  return (
    isGutenbergHost(host) ||
    (mirrorPath !== undefined &&
      u.pathname.toLowerCase().startsWith(mirrorPath))
  );
}

const isMaskable = (o: Record<string, unknown>): boolean => {
  if (o.licenseCode === 'PD-US') return true;
  if (
    typeof o.sourceName === 'string' &&
    /gutenberg/i.test(o.sourceName.trim())
  ) {
    return true;
  }
  return typeof o.sourceUrl === 'string' && isGutenbergUrl(o.sourceUrl);
};

export const MAX_MASK_DEPTH = 64;

const NATIVE_TO_JSON = new Set<unknown>([
  undefined,
  Date.prototype.toJSON,
  Buffer.prototype.toJSON,
]);

const isNativeLeaf = (v: object): boolean =>
  (v instanceof Date || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) &&
  NATIVE_TO_JSON.has((v as { toJSON?: unknown }).toJSON);

type Seen = {
  active: Set<object>;
  done: Map<string, Map<object, unknown>>;
  cut: boolean;
  hooked: boolean;
};

export const MAX_MASK_PASSES = 8;

export function maskSourceFieldsForPublic<T>(value: T): T {
  let out: unknown = value;
  for (let pass = 0; pass < MAX_MASK_PASSES; pass++) {
    const seen: Seen = {
      active: new Set(),
      done: new Map(),
      cut: false,
      hooked: false,
    };
    out = walk(out, seen, 0, '', false, false);
    if (!seen.hooked) return out as T;
  }
  throw new Error('toJSON hooks kept changing the response while masking it');
}

const setOwn = (target: object, k: string, v: unknown) =>
  Object.defineProperty(target, k, {
    value: v,
    enumerable: true,
    writable: true,
    configurable: true,
  });

function walk(
  value: unknown,
  seen: Seen,
  depth: number,
  key: string,
  forceMask: boolean,
  projected: boolean,
): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (!projected && isNativeLeaf(value)) return value;
  if (depth > MAX_MASK_DEPTH || seen.active.has(value)) {
    seen.cut = true;
    return null;
  }
  const toJSON = projected ? undefined : (value as { toJSON?: unknown }).toJSON;
  const doneKey = `${depth}:${forceMask}:${projected}`;
  let done = seen.done.get(doneKey);
  if (!done) seen.done.set(doneKey, (done = new Map<object, unknown>()));
  if (done.has(value)) return done.get(value);

  const outerCut = seen.cut;
  seen.cut = false;
  seen.active.add(value);
  let result: unknown;
  if (typeof toJSON === 'function') {
    result = walkProjection(value, toJSON, seen, depth, key);
    seen.cut = seen.hooked = true;
  } else {
    result = walkOwn(value, seen, depth, forceMask, projected);
    if (!seen.cut) done.set(value, result);
  }
  seen.active.delete(value);
  seen.cut ||= outerCut;
  return result;
}

function walkProjection(
  value: object,
  toJSON: Function,
  seen: Seen,
  depth: number,
  key: string,
): unknown {
  const json: unknown = toJSON.call(value, key);
  const force = isMaskable(value as Record<string, unknown>);
  if (json === value) return walkOwn(value, seen, depth, force, true);
  return walk(json, seen, depth + 1, key, force, true);
}

function walkOwn(
  value: object,
  seen: Seen,
  depth: number,
  forceMask: boolean,
  projected: boolean,
): unknown {
  if (Array.isArray(value)) {
    let copy: unknown[] | null = projected ? value.slice() : null;
    for (let i = 0; i < value.length; i++) {
      const next = walk(value[i], seen, depth + 1, String(i), false, false);
      if (next !== value[i]) {
        copy ??= value.slice();
        copy[i] = next;
      }
    }
    return copy ?? value;
  }
  const rec = value as Record<string, unknown>;
  let copy: object | null = null;
  const ensure = (): object => {
    if (copy) return copy;
    copy = projected
      ? {}
      : (Object.create(Object.getPrototypeOf(rec) as object | null) as object);
    for (const k of Object.keys(rec)) {
      const v = rec[k];
      if (!(projected && k === 'toJSON' && typeof v === 'function')) {
        setOwn(copy, k, v);
      }
    }
    return copy;
  };
  if (projected) ensure();
  for (const k of Object.keys(rec)) {
    const next = walk(rec[k], seen, depth + 1, k, false, false);
    if (next !== rec[k]) setOwn(ensure(), k, next);
  }
  if (forceMask || isMaskable(rec)) {
    for (const k of MASKED_KEYS) {
      if (k in rec && rec[k] !== null) setOwn(ensure(), k, null);
    }
  }
  return copy ?? value;
}
