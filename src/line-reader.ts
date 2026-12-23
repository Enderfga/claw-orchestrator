/**
 * An engine's output, one line at a time.
 *
 * Only `\n` ends a line. Node's readline also ends one at U+2028 and U+2029,
 * which JSON carries unescaped inside a string, so an event whose text held one
 * arrived as two halves that do not parse.
 */

import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

/** Emits `line` for each line (its `\r\n` or `\n` removed), and `error` when the stream fails and someone listens. */
export class LineReader extends EventEmitter {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';
  private closed = false;

  constructor(input: Readable) {
    super();
    // After close() the stream still drains: a process whose output nobody reads can hang on a full pipe.
    input.on('data', (chunk: Buffer) => this.read(this.decoder.write(chunk)));
    input.on('end', () => {
      this.read(this.decoder.end());
      if (this.pending) this.line(this.pending);
      this.pending = '';
    });
    input.on('error', (err: Error) => {
      if (!this.closed && this.listenerCount('error') > 0) this.emit('error', err);
    });
  }

  /** No line is given from now on. */
  close(): void {
    this.closed = true;
    this.pending = '';
  }

  private read(text: string): void {
    let start = 0;
    let nl: number;
    while (!this.closed && (nl = text.indexOf('\n', start)) >= 0) {
      const line = this.pending + text.slice(start, nl);
      this.pending = '';
      start = nl + 1;
      this.line(line);
    }
    if (!this.closed) this.pending += text.slice(start);
  }

  private line(text: string): void {
    this.emit('line', text.endsWith('\r') ? text.slice(0, -1) : text);
  }
}
