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
  if (!('sourceName' in o || 'sourceUrl' in o)) return false;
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

const isWalkable = (v: unknown): v is object =>
  typeof v === 'object' &&
  v !== null &&
  !(v instanceof Date) &&
  !ArrayBuffer.isView(v) &&
  !(v instanceof ArrayBuffer);

export function maskSourceFieldsForPublic<T>(value: T): T {
  return walk(value, new Map(), 0) as T;
}

function walk(
  value: unknown,
  seen: Map<object, unknown>,
  depth: number,
  key = '',
  forceMask = false,
): unknown {
  if (!isWalkable(value)) return value;
  if (depth > MAX_MASK_DEPTH) return null;
  if (forceMask) seen = new Map();
  if (seen.has(value)) return seen.get(value);
  seen.set(value, null);

  let result: unknown;
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') {
    let json: unknown;
    try {
      json = (toJSON as (k: string) => unknown).call(value, key);
    } catch {
      seen.set(value, null);
      return null;
    }
    if (json !== value) {
      const originalIsCredit = isMaskable(value as Record<string, unknown>);
      const masked = walk(json, seen, depth + 1, key, originalIsCredit);
      result = masked === json ? value : masked;
      seen.set(value, result);
      return result;
    }
  }
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const next = walk(value[i], seen, depth + 1, String(i));
      if (next !== value[i]) {
        copy ??= value.slice();
        copy[i] = next;
      }
    }
    result = copy ?? value;
  } else {
    const rec = value as Record<string, unknown>;
    let copy: Record<string, unknown> | null = null;
    const ensure = () =>
      (copy ??= Object.assign(
        Object.create(Object.getPrototypeOf(rec) as object | null) as Record<
          string,
          unknown
        >,
        rec,
      ));
    for (const k of Object.keys(rec)) {
      const next = walk(rec[k], seen, depth + 1, k);
      if (next !== rec[k]) ensure()[k] = next;
    }
    if (forceMask || isMaskable(rec)) {
      for (const k of MASKED_KEYS) {
        if (k in rec && rec[k] !== null) ensure()[k] = null;
      }
    }
    result = copy ?? value;
  }
  seen.set(value, result);
  return result;
}
