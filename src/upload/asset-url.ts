const MAX_PATH_SEGMENTS = 16;
const VERSION = /^v\d+$/;
const TRANSFORMATION = /^[a-z]{1,3}_[^,]*(,[a-z]{1,3}_[^,]*)*$/;

const onCloudinary = (host: string): boolean =>
  host === 'cloudinary.com' || host.endsWith('.cloudinary.com');

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

export function publicIdsInUrl(url: string, cloudName?: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  if (!onCloudinary(parsed.hostname)) return [];
  const raw = parsed.pathname.split('/', MAX_PATH_SEGMENTS + 1);
  if (raw.length > MAX_PATH_SEGMENTS) return [];
  const [cloud, , , ...rest] = raw.filter(Boolean).map(decodeSegment);
  if (rest.length === 0 || (cloudName && cloud !== cloudName)) return [];
  const version = rest.findIndex((segment) => VERSION.test(segment));
  let start = version + 1;
  for (let i = 0; version < 0 && i < MAX_PATH_SEGMENTS; i++) {
    if (start >= rest.length - 1 || !TRANSFORMATION.test(rest[start])) break;
    start++;
  }
  const id = rest.slice(start).join('/');
  return [...new Set([id, id.replace(/\.[^./]*$/, '')])].filter(Boolean);
}

export function escapesCloudinaryPath(url: string): boolean {
  try {
    if (!onCloudinary(new URL(url).hostname)) return false;
  } catch {
    return false;
  }
  return /[%\\]/.test(url.split(/[?#]/)[0]);
}
