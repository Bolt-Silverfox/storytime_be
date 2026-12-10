const CRLF = Buffer.from('\r\n');

export class RespCommandReader {
  private pending = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    this.pending = Buffer.concat([this.pending, chunk]);
    const names: string[] = [];
    for (;;) {
      const parsed = this.readCommand(this.pending);
      if (!parsed) return names;
      names.push(parsed.name.toLowerCase());
      this.pending = this.pending.subarray(parsed.length);
    }
  }

  private readCommand(
    buffer: Buffer,
  ): { name: string; length: number } | undefined {
    const header = this.readLine(buffer, 0, '*');
    if (!header) return undefined;
    let offset = header.next;
    let name = '';
    for (let i = 0; i < header.value; i++) {
      const size = this.readLine(buffer, offset, '$');
      if (!size) return undefined;
      const end = size.next + size.value;
      if (buffer.length < end + CRLF.length) return undefined;
      if (i === 0) name = buffer.toString('utf8', size.next, end);
      offset = end + CRLF.length;
    }
    return { name, length: offset };
  }

  private readLine(
    buffer: Buffer,
    offset: number,
    prefix: string,
  ): { value: number; next: number } | undefined {
    const end = buffer.indexOf(CRLF, offset);
    if (end === -1) return undefined;
    if (buffer.toString('utf8', offset, offset + 1) !== prefix) {
      throw new Error(`Unexpected RESP frame: expected ${prefix}`);
    }
    return {
      value: Number(buffer.toString('utf8', offset + 1, end)),
      next: end + CRLF.length,
    };
  }
}
