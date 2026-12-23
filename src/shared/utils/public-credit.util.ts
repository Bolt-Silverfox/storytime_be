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

type Row = Record<string, unknown>;

const isObject = (v: unknown): v is object =>
  typeof v === 'object' && v !== null;

function nullSourceKeys(target: Row): void {
  for (const k of MASKED_KEYS) if (k in target) target[k] = null;
}

const isBoxed = (v: object): boolean =>
  v instanceof Number ||
  v instanceof String ||
  v instanceof Boolean ||
  v instanceof BigInt;

const lazySource = new WeakMap<object, object>();

function maskProjection(this: object, key: string, value: unknown): unknown {
  if (!isObject(value) || Array.isArray(value) || isBoxed(value)) return value;
  const holder = lazySource.get(this) ?? this;
  const slot = Object.getOwnPropertyDescriptor(holder, key);
  if (!slot || !('value' in slot)) return value;
  const original: unknown = slot.value;
  if (
    original === value ||
    !isObject(original) ||
    !isMaskable(original as Row)
  ) {
    return value;
  }
  const masked = MASKED_KEYS as readonly string[];
  const lazy: Row = {};
  for (const k of Object.keys(value)) {
    Object.defineProperty(lazy, k, {
      enumerable: true,
      get: masked.includes(k) ? () => null : () => (value as Row)[k],
    });
  }
  lazySource.set(lazy, value);
  return lazy;
}

function maskPlain(root: unknown): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!isObject(node)) continue;
    if (Array.isArray(node)) {
      for (const v of node) if (isObject(v)) stack.push(v);
      continue;
    }
    const rec = node as Row;
    if (isMaskable(rec)) nullSourceKeys(rec);
    for (const v of Object.values(rec)) if (isObject(v)) stack.push(v);
  }
}

export function maskSourceFieldsForPublic<T>(value: T): T {
  const text = JSON.stringify(value, maskProjection);
  if (text === undefined) return undefined as T;
  const plain: unknown = JSON.parse(text);
  maskPlain(plain);
  return plain as T;
}
