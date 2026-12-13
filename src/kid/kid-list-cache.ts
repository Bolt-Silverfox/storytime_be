import { randomUUID } from 'crypto';
import type { Cache } from 'cache-manager';
import {
  CACHE_KEYS,
  CACHE_TTL_MS,
} from '@/shared/constants/cache-keys.constants';

export async function invalidateKidList(
  cache: Cache,
  parentId: string,
): Promise<void> {
  await cache.set(
    CACHE_KEYS.USER_KIDS_GENERATION(parentId),
    randomUUID(),
    CACHE_TTL_MS.USER_DATA,
  );
}

export async function currentKidListKey(
  cache: Cache,
  parentId: string,
): Promise<string | null> {
  try {
    const generationKey = CACHE_KEYS.USER_KIDS_GENERATION(parentId);
    let generation = await cache.get<string>(generationKey);
    if (!generation) {
      generation = randomUUID();
      await cache.set(generationKey, generation, CACHE_TTL_MS.USER_DATA);
    }
    return `${CACHE_KEYS.USER_KIDS(parentId)}:${generation}`;
  } catch {
    return null;
  }
}
