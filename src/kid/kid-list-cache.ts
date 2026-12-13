import { randomUUID } from 'crypto';
import type { Cache } from 'cache-manager';
import {
  CACHE_KEYS,
  CACHE_TTL_MS,
} from '@/shared/constants/cache-keys.constants';

function storeSharedByAllWorkers(cache: Cache) {
  return cache.stores[cache.stores.length - 1];
}

export async function invalidateKidList(
  cache: Cache,
  parentId: string,
): Promise<void> {
  await storeSharedByAllWorkers(cache).set(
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
    const store = storeSharedByAllWorkers(cache);
    const generationKey = CACHE_KEYS.USER_KIDS_GENERATION(parentId);
    let generation = await store.get<string>(generationKey);
    if (!generation) {
      generation = randomUUID();
      if (!(await store.set(generationKey, generation, CACHE_TTL_MS.USER_DATA)))
        return null;
    }
    return `${CACHE_KEYS.USER_KIDS(parentId)}:${generation}`;
  } catch {
    return null;
  }
}
