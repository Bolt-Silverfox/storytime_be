import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import {
  CACHE_KEYS,
  CACHE_TTL_MS,
} from '@/shared/constants/cache-keys.constants';

export const KID_LIST_GENERATION_WAIT_MS = 1000;

const logger = new Logger('KidListCache');

function storeSharedByAllWorkers(cache: Cache) {
  return cache.stores[cache.stores.length - 1];
}

function withinGenerationWait<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('kid list generation timed out')),
      KID_LIST_GENERATION_WAIT_MS,
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export async function invalidateKidList(
  cache: Cache,
  parentId: string,
): Promise<boolean> {
  const rotated = await storeSharedByAllWorkers(cache).set(
    CACHE_KEYS.USER_KIDS_GENERATION(parentId),
    randomUUID(),
    CACHE_TTL_MS.USER_DATA,
  );
  if (!rotated) {
    logger.warn(
      'Kid list cache not invalidated: the shared cache refused the new generation',
    );
  }
  return rotated;
}

export async function currentKidListKey(
  cache: Cache,
  parentId: string,
): Promise<string | null> {
  try {
    const store = storeSharedByAllWorkers(cache);
    const generationKey = CACHE_KEYS.USER_KIDS_GENERATION(parentId);
    let generation = await withinGenerationWait(
      store.get<string>(generationKey),
    );
    if (!generation) {
      generation = randomUUID();
      const stored = await withinGenerationWait(
        store.set(generationKey, generation, CACHE_TTL_MS.USER_DATA),
      );
      if (!stored) return null;
    }
    return `${CACHE_KEYS.USER_KIDS(parentId)}:${generation}`;
  } catch {
    return null;
  }
}
