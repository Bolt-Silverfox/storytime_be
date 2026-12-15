const MAX_PUBLIC_ID_SEGMENTS = 8;

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split(/[?#]/)[0];
  }
};

export function publicIdsInUrl(url: string): string[] {
  const segments = pathOf(url)
    .split('/')
    .filter(Boolean)
    .slice(-MAX_PUBLIC_ID_SEGMENTS);
  const ids: string[] = [];
  for (let start = 0; start < MAX_PUBLIC_ID_SEGMENTS; start++) {
    const tail = segments.slice(start);
    if (tail.length === 0) break;
    const id = tail.join('/');
    ids.push(id, id.replace(/\.[^./]*$/, ''));
  }
  return [...new Set(ids)];
}

export function escapesCloudinaryPath(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  const cloudinary =
    host === 'cloudinary.com' || host.endsWith('.cloudinary.com');
  return cloudinary && /[%\\]/.test(url.split(/[?#]/)[0]);
}
