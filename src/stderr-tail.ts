/**
 * What an engine process printed last on stderr, for the error that reports its exit: the
 * reason a CLI gives for ending (an unknown option, a broken config file, no memory left)
 * is on no other channel, and a caller over MCP or HTTP cannot read the server's log.
 */

import { sanitizeSecrets } from './sanitize.js';

const KEPT_CHARS = 2000;
const SHOWN_CHARS = 500;

/** Stands before the tail in an error message; `usageLimitKind` reads nothing after it. */
export const STDERR_TAIL_MARK = '; its stderr ended: ';

/** One per process. */
export class StderrTail {
  private text = '';

  constructor(private readonly sanitize: (text: string) => string = sanitizeSecrets) {}

  add(data: Buffer | string): void {
    this.text = (this.text + this.sanitize(data.toString())).slice(-KEPT_CHARS);
  }

  /** The end of the process's stderr, to append to an error message; empty when it printed nothing. */
  suffix(): string {
    const tail = this.text.trim().slice(-SHOWN_CHARS).trim();
    return tail ? `${STDERR_TAIL_MARK}${tail}` : '';
  }
}
