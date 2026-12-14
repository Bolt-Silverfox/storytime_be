const MAX_PUBLIC_ID_SEGMENTS = 8;

const onCloudinary = (url: string): boolean => {
  try {
    const host = new URL(url).hostname;
    return host === 'cloudinary.com' || host.endsWith('.cloudinary.com');
  } catch {
    return false;
  }
};

export function publicIdsInUrl(url: string): string[] {
  if (!onCloudinary(url)) return [];
  const segments = new URL(url).pathname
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
  return onCloudinary(url) && /[%\\]/.test(url.split(/[?#]/)[0]);
}
