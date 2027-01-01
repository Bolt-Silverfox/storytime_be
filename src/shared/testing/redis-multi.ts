type Read = (key: string) => Promise<unknown>;

export const fakeMulti =
  (
    reads: { hgetall: Read; smembers: Read },
    afterExec: (keys: string[]) => Promise<void> = () => Promise.resolve(),
  ) =>
  () => {
    const keys: string[] = [];
    const queued: Array<() => Promise<unknown>> = [];
    const transaction = {
      hgetall: (key: string) => {
        keys.push(key);
        queued.push(() => reads.hgetall(key));
        return transaction;
      },
      smembers: (key: string) => {
        keys.push(key);
        queued.push(() => reads.smembers(key));
        return transaction;
      },
      exec: async () => {
        const results: Array<[null, unknown]> = [];
        for (const read of queued) results.push([null, await read()]);
        await afterExec(keys);
        return results;
      },
    };
    return transaction;
  };
