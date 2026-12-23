import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import { LineReader } from '../line-reader.js';

const tick = () => new Promise((r) => setTimeout(r, 5));

function reading() {
  const input = new PassThrough();
  const lines: string[] = [];
  const reader = new LineReader(input);
  reader.on('line', (line: string) => lines.push(line));
  return { input, lines, reader };
}

describe('LineReader', () => {
  it('ends a line only at a newline, and drops the carriage return before it', async () => {
    const { input, lines } = reading();
    input.write('a\u2028b\u2029c\u0085d\re\r\n\nnext\n');
    await tick();
    expect(lines).toEqual(['a\u2028b\u2029c\u0085d\re', '', 'next']);
  });

  it('joins lines and characters cut across chunks, and gives the unfinished last line at the end', async () => {
    const { input, lines } = reading();
    for (const byte of Buffer.from('née\nlast')) input.write(Buffer.from([byte]));
    await tick();
    expect(lines).toEqual(['née']);
    input.end();
    await tick();
    expect(lines).toEqual(['née', 'last']);
  });

  it('gives no line after close(), the rest of a chunk included, and keeps the stream draining', async () => {
    const { input, lines, reader } = reading();
    reader.once('line', () => reader.close());
    input.write('one\ntwo\n');
    input.end('three\n');
    await tick();
    expect(lines).toEqual(['one']);
    expect(input.readableEnded).toBe(true);
  });

  it('passes a stream error on, and drops one nobody listens for', async () => {
    const heard = reading();
    const errors: string[] = [];
    heard.reader.on('error', (err: Error) => errors.push(err.message));
    heard.input.destroy(new Error('reset'));
    reading().input.destroy(new Error('unheard'));
    await tick();
    expect(errors).toEqual(['reset']);
  });
});
