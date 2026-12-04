import { RespCommandReader } from './resp-command-reader';

const frame = (...args: string[]) =>
  `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`)
    .join('')}`;

describe('RespCommandReader', () => {
  it('names each complete command once, however the bytes are split', () => {
    const wire = Buffer.from(
      frame('eval', 'return 1', '1', 'k', '60000') +
        frame('get', 'k') +
        frame('EVAL', 'x\r\n*2', '0'),
    );
    const reader = new RespCommandReader();
    const names: string[] = [];

    for (let i = 0; i < wire.length; i += 3) {
      names.push(...reader.push(wire.subarray(i, i + 3)));
    }

    expect(names).toEqual(['eval', 'get', 'eval']);
  });

  it('names nothing until a command is complete', () => {
    const reader = new RespCommandReader();

    expect(reader.push(Buffer.from('*2\r\n$4\r\neva'))).toEqual([]);
    expect(reader.push(Buffer.from('l\r\n$1\r\n'))).toEqual([]);
    expect(reader.push(Buffer.from('0\r\n'))).toEqual(['eval']);
  });
});
