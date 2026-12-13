import { createCache, type Cache } from 'cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Keyv from 'keyv';
import { CacheableMemory } from 'cacheable';
import { KidService } from './kid.service';
import type { IKidRepository } from './repositories';
import type { VoiceService } from '../voice/voice.service';
import { invalidateKidList } from './kid-list-cache';

const parentId = 'parent-1';
const kidWithVoice = { id: 'kid-1', parentId, preferredVoiceId: 'voice-1' };
const kidWithoutVoice = { ...kidWithVoice, preferredVoiceId: null };

function workerCache(redis: Map<string, unknown>): Cache {
  return createCache({
    stores: [
      new Keyv({ store: new CacheableMemory({ lruSize: 5000 }) }),
      new Keyv({ store: redis }),
    ] as unknown as Cache['stores'],
  });
}

describe('kid list cache across workers', () => {
  it('shows a cleared preference on every worker once one worker invalidates the list', async () => {
    const redis = new Map<string, unknown>();
    const workerA = workerCache(redis);
    const workerB = workerCache(redis);
    const findAllByParentId = jest.fn().mockResolvedValue([kidWithVoice]);
    const service = (cache: Cache) =>
      new KidService(
        { findAllByParentId } as unknown as IKidRepository,
        {} as VoiceService,
        cache,
        new EventEmitter2(),
      );

    await expect(service(workerB).findAllByUser(parentId)).resolves.toEqual([
      kidWithVoice,
    ]);
    await expect(service(workerA).findAllByUser(parentId)).resolves.toEqual([
      kidWithVoice,
    ]);

    findAllByParentId.mockResolvedValue([kidWithoutVoice]);
    await invalidateKidList(workerA, parentId);

    await expect(service(workerB).findAllByUser(parentId)).resolves.toEqual([
      kidWithoutVoice,
    ]);
  });
});
