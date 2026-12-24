type Read = (key: string) => Promise<unknown>;

export const fakeMulti = (reads: { hgetall: Read; smembers: Read }) => () => {
  const queued: Array<() => Promise<unknown>> = [];
  const transaction = {
    hgetall: (key: string) => {
      queued.push(() => reads.hgetall(key));
      return transaction;
    },
    smembers: (key: string) => {
      queued.push(() => reads.smembers(key));
      return transaction;
    },
    exec: async () => {
      const results: Array<[null, unknown]> = [];
      for (const read of queued) results.push([null, await read()]);
      return results;
    },
  };
  return transaction;
};
