/**
 * The lines of an engine's stdout, as every wrapper that reads JSON lines needs
 * them. `node:readline` also ends a line at U+2028 and U+2029, which JSON may
 * carry raw inside a string, so an event holding one came out as two broken
 * halves. Only a newline ends a line here (a carriage return before it is
 * dropped), and a multi-byte character may be split across two chunks.
 */
import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';

export class LineReader {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';
  private closed = false;

  /**
   * `onLine` gets each line, and whether a newline ended it (only the stream's
   * last may lack one). A stream fault goes to `onError`; without it the fault
   * is dropped, and the process's own exit says what happened.
   */
  constructor(
    stream: Readable | null | undefined,
    private readonly onLine: (line: string, terminated: boolean) => void,
    onError?: (err: Error) => void,
  ) {
    stream?.on('data', (chunk: Buffer) => this.take(chunk));
    stream?.on('end', () => this.end());
    stream?.on('error', (err: Error) => onError?.(err));
  }

  private take(chunk: Buffer): void {
    if (this.closed) return;
    // Only the new text is searched, and nothing is pending while a line is handed over.
    const text = this.decoder.write(chunk);
    let start = 0;
    let nl: number;
    while (!this.closed && (nl = text.indexOf('\n', start)) >= 0) {
      const line = this.pending + text.slice(start, nl);
      this.pending = '';
      start = nl + 1;
      this.onLine(line.endsWith('\r') ? line.slice(0, -1) : line, true);
    }
    if (!this.closed) this.pending += text.slice(start);
  }

  /** The stream is over: hand over the last line when no newline ended it. Safe to call again. */
  end(): void {
    if (this.closed) return;
    this.closed = true;
    const rest = this.pending + this.decoder.end();
    this.pending = '';
    if (rest) this.onLine(rest, false);
  }

  /** Hand over nothing more. The stream is still read, so the process can end. */
  close(): void {
    this.closed = true;
    this.pending = '';
  }
}
