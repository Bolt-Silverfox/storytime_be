import {
  MARK_FAILED_SCRIPT,
  UPDATE_META_SCRIPT,
} from '@/voice/queue/tts-batch-scripts';

export type RedisModelState = {
  hashes: Record<string, Record<string, string>>;
  sets: Record<string, string[]>;
};

export class TtsBatchRedisModel {
  readonly hashes = new Map<string, Record<string, string>>();
  readonly sets = new Map<string, Set<string>>();

  static from(state: RedisModelState): TtsBatchRedisModel {
    const model = new TtsBatchRedisModel();
    for (const [key, hash] of Object.entries(state.hashes)) {
      model.hashes.set(key, { ...hash });
    }
    for (const [key, members] of Object.entries(state.sets)) {
      model.sets.set(key, new Set(members));
    }
    return model;
  }

  state(): RedisModelState {
    return {
      hashes: Object.fromEntries(
        [...this.hashes].map(([key, hash]) => [key, { ...hash }]),
      ),
      sets: Object.fromEntries(
        [...this.sets].map(([key, members]) => [key, [...members].sort()]),
      ),
    };
  }

  run(script: string, keys: string[], argv: string[]): number {
    if (script === UPDATE_META_SCRIPT) return this.updateMeta(keys, argv);
    if (script === MARK_FAILED_SCRIPT) return this.markFailed(keys, argv);
    throw new Error('Unknown script');
  }

  private updateMeta([meta]: string[], [generation, , ...pairs]: string[]) {
    const hash = this.hashes.get(meta);
    if (!hash) return 0;
    if (Number(hash.writtenGeneration ?? '-1') > Number(generation)) {
      return -1;
    }
    hash.writtenGeneration = generation;
    for (let i = 0; i < pairs.length; i += 2) hash[pairs[i]] = pairs[i + 1];
    return 1;
  }

  private markFailed([failed, completed]: string[], [index]: string[]) {
    if (this.hashes.get(completed)?.[index] !== undefined) return 0;
    const members = this.sets.get(failed) ?? new Set<string>();
    members.add(index);
    this.sets.set(failed, members);
    return 1;
  }
}
