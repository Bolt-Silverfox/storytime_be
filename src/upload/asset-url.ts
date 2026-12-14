const MAX_PUBLIC_ID_SEGMENTS = 8;

const decodeEscapes = (path: string): string =>
  path.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split(/[?#]/)[0];
  }
};

export function publicIdsInUrl(url: string): string[] {
  const segments = decodeEscapes(pathOf(url))
    .split('/')
    .filter(Boolean)
    .slice(-MAX_PUBLIC_ID_SEGMENTS);
  const ids: string[] = [];
  for (let start = 0; start < segments.length; start++) {
    const id = segments.slice(start).join('/');
    ids.push(id, id.replace(/\.[^./]*$/, ''));
  }
  return [...new Set(ids)];
}
