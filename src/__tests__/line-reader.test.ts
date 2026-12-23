import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { LineReader } from '../line-reader.js';

function read() {
  const stream = new EventEmitter();
  const lines: Array<[string, boolean]> = [];
  const errors: string[] = [];
  const reader = new LineReader(
    stream as never,
    (line, terminated) => lines.push([line, terminated]),
    (err) => errors.push(err.message),
  );
  return { stream, lines, errors, reader };
}

describe('LineReader', () => {
  it('ends a line at a newline only, with a carriage return dropped', () => {
    const { stream, lines } = read();
    stream.emit('data', Buffer.from('a\u2028b\u2029c\rd\r\n\ne'));
    stream.emit('data', Buffer.from('f\n'));
    expect(lines).toEqual([
      ['a\u2028b\u2029c\rd', true],
      ['', true],
      ['ef', true],
    ]);
  });

  it('keeps a character split across chunks, and hands over the unterminated last line once', () => {
    const { stream, lines, reader } = read();
    for (const byte of Buffer.from('你好\n再见')) stream.emit('data', Buffer.from([byte]));
    stream.emit('end');
    reader.end();
    expect(lines).toEqual([
      ['你好', true],
      ['再见', false],
    ]);
  });

  it('hands over nothing once closed, even from the chunk being read', () => {
    const stream = new EventEmitter();
    const lines: string[] = [];
    const reader: LineReader = new LineReader(stream as never, (line) => {
      lines.push(line);
      reader.close();
    });
    stream.emit('data', Buffer.from('one\ntwo\nthree'));
    stream.emit('end');
    expect(lines).toEqual(['one']);
  });

  it('reports a stream fault to its listener, and never throws one', () => {
    const { stream, errors } = read();
    stream.emit('error', new Error('reset'));
    expect(errors).toEqual(['reset']);
  });
});
