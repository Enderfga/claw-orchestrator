/**
 * The one grammar of what agents write to act on a forum, and the one fence on
 * what they are handed.
 *
 * Blocks: an agent posts, answers, or (in a swarm) acts by writing a tag block in
 * its reply — `<new-forum-post>`, `<swarm-post>`, `<swarm-add>`… A block counts
 * only where an agent means it: at the start of a line, outside a fenced code
 * block, and closed (or self-closing). A block shown as an example, quoted from a
 * post, or printed inside code is text, not an act.
 *
 * Fence: text an agent is handed (a post, a roster, a message) can carry a block
 * or an envelope another agent wrote. Its opening bracket is escaped, so a block
 * one agent wrote is never one another agent copies into its reply and runs, and
 * an envelope's closing tag in a body cannot end the envelope early and forge a
 * second one with a sender of its choosing.
 */

/** A block an agent wrote in its reply. */
export interface AgentBlock {
  /** The tag, lowercase: `new-forum-post`, `swarm-post`, … */
  tag: string;
  attrs: Record<string, string>;
  /** The text between the tags, trimmed; `''` for a self-closing block. */
  body: string;
  /** Where it starts and ends in the text it was read from. */
  start: number;
  end: number;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The attributes of a block's opening tag: `name="…"` or `name='…'`, names lowercased. */
export function blockAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  }
  return out;
}

/** Where in a line inline code (`…`, ``…``) runs: [start, end) pairs, ends exclusive. */
function inlineCode(line: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let i = 0;
  while (i < line.length) {
    const open = line.indexOf('`', i);
    if (open < 0) break;
    let n = 1;
    while (line[open + n] === '`') n++;
    const ticks = '`'.repeat(n);
    let close = line.indexOf(ticks, open + n);
    // A run of exactly n backticks closes it; a longer run does not.
    while (close >= 0 && line[close + n] === '`') close = line.indexOf(ticks, close + n + 1);
    if (close < 0) break;
    spans.push([open, close + n]);
    i = close + n;
  }
  return spans;
}

export interface AgentBlockOptions {
  /**
   * Blocks may start anywhere in a line, not only at its start; still never in a
   * fenced code block or in inline code. For blocks whose misreading costs little
   * and that agents write mid-sentence (`Done. <new-forum-post …>`). Default: at
   * the start of a line only, for blocks that act (a swarm's add, land, done).
   */
  anywhere?: boolean;
  /**
   * Also a block opened and not closed, running to the end of the text: for a reply still
   * being written, where what follows an opening tag is that block's.
   */
  unclosed?: boolean;
}

/**
 * The blocks with one of `tags` in `text`, in order. A block is never inside a
 * fenced code block (``` or ~~~); it starts at the start of a line (after spaces
 * or tabs), or with `anywhere` at any point outside inline code; and it is closed
 * by its own closing tag or written self-closing (`<swarm-sync/>`). An unclosed
 * block is not one, unless `unclosed` asks for it.
 */
export function agentBlocks(text: string, tags: readonly string[], opts: AgentBlockOptions = {}): AgentBlock[] {
  if (!text || tags.length === 0) return [];
  const alt = tags.map(escapeRe).join('|');
  const openAt = new RegExp(`^<(${alt})(?=[\\s/>])([^>]*?)(\\/?)>`, 'i');
  const openAny = new RegExp(`<(${alt})(?=[\\s/>])`, 'gi');
  const out: AgentBlock[] = [];
  let fence: string | undefined;
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf('\n', i);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(i, lineEnd);
    const trimmed = line.replace(/^[ \t]+/, '');
    const fenceMark = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      if (fenceMark && fenceMark[1][0] === fence[0] && fenceMark[1].length >= fence.length) fence = undefined;
      i = lineEnd + 1;
      continue;
    }
    // A backtick fence's opening line holds no other backtick: "```npm test``` passes." is inline code.
    if (fenceMark && (fenceMark[1][0] === '~' || !trimmed.slice(fenceMark[1].length).includes('`'))) {
      fence = fenceMark[1];
      i = lineEnd + 1;
      continue;
    }
    // Where a block may open on this line.
    const starts: number[] = [];
    if (opts.anywhere) {
      const code = inlineCode(line);
      for (const m of line.matchAll(openAny)) {
        const at = m.index;
        if (!code.some(([a, b]) => at >= a && at < b)) starts.push(i + at);
      }
    } else {
      starts.push(i + (line.length - trimmed.length));
    }
    let next = lineEnd + 1;
    for (const at of starts) {
      if (at < i || (out.length && at < out[out.length - 1].end)) continue;
      const m = text.slice(at).match(openAt);
      if (!m) continue;
      const tag = m[1].toLowerCase();
      const attrs = blockAttrs(m[2]);
      const afterOpen = at + m[0].length;
      if (m[3] === '/') {
        out.push({ tag, attrs, body: '', start: at, end: afterOpen });
        next = Math.max(next, afterOpen);
        continue;
      }
      const close = new RegExp(`</${escapeRe(tag)}\\s*>`, 'i').exec(text.slice(afterOpen));
      if (!close) {
        if (!opts.unclosed) continue;
        out.push({ tag, attrs, body: text.slice(afterOpen).trim(), start: at, end: text.length });
        return out;
      }
      const end = afterOpen + close.index + close[0].length;
      out.push({ tag, attrs, body: text.slice(afterOpen, afterOpen + close.index).trim(), start: at, end });
      if (end > lineEnd) {
        // The block ran past this line: go on after it, from the start of whatever follows on its last line.
        next = end;
        break;
      }
    }
    i = next;
  }
  return out;
}

/** The text with these blocks taken out: what the agent said to whoever reads the turn. */
export function withoutBlocks(text: string, blocks: readonly AgentBlock[]): string {
  if (!blocks.length) return text;
  let out = '';
  let at = 0;
  for (const b of blocks) {
    out += text.slice(at, b.start);
    at = b.end;
  }
  out += text.slice(at);
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** The names a block's `to` attribute lists: `to="a, @b c"`, without `@`, deduplicated. */
export function blockRecipients(block: AgentBlock, opts: { lowercase?: boolean } = {}): string[] {
  return [
    ...new Set(
      (block.attrs.to ?? '')
        .split(/[\s,]+/)
        .map((n) => n.replace(/^@/, '').trim())
        .map((n) => (opts.lowercase ? n.toLowerCase() : n))
        .filter(Boolean),
    ),
  ];
}

/** How much of the text before a chunk is read with it: more than any tag a chunk's edge can cut. */
const RELAY_OVERLAP = 64;

/**
 * Blocks as a reply streams in, each taken once: `take` is given the reply so
 * far — streamed text as it grows, or the turn's whole reply — and answers the
 * complete blocks with one of its tags it has not taken.
 */
export class BlockRelay {
  private readonly seen = new Set<string>();
  private readonly closing: RegExp;
  private readonly opening: RegExp;
  /** The text last given: its length and its end. */
  private length = 0;
  private tail = '';
  /** One of the tags has been opened in it. */
  private opened = false;

  constructor(
    readonly tags: readonly string[],
    private readonly opts: AgentBlockOptions = {},
  ) {
    this.closing = new RegExp(`</(?:${tags.map(escapeRe).join('|')})\\s*>|/>`, 'i');
    this.opening = new RegExp(`<(?:${tags.map(escapeRe).join('|')})`, 'i');
  }

  private static key(b: AgentBlock): string {
    const attrs = Object.keys(b.attrs)
      .sort()
      .map((k) => `${k}=${b.attrs[k]}`)
      .join('\u0000');
    return `${b.tag}\u0001${attrs}\u0001${b.body}`;
  }

  take(text: string): AgentBlock[] {
    // Called for every chunk of a reply: only one that can complete a block is worth a scan of the
    // whole text. A text that did not grow (the turn's whole reply) or is another one is read whole.
    const grew = text.length > this.length && text.startsWith(this.tail, this.length - this.tail.length);
    const fresh = grew ? text.slice(Math.max(0, this.length - RELAY_OVERLAP)) : text;
    this.opened = (grew && this.opened) || this.opening.test(fresh);
    this.length = text.length;
    this.tail = text.slice(-RELAY_OVERLAP);
    if (!this.opened || !this.closing.test(fresh)) return [];
    return this.scan(text);
  }

  private scan(text: string): AgentBlock[] {
    const fresh: AgentBlock[] = [];
    for (const b of agentBlocks(text, this.tags, this.opts)) {
      const key = BlockRelay.key(b);
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      fresh.push(b);
    }
    return fresh;
  }

  /** Whether this block was taken already, so the turn's end does not act on it again. */
  has(b: AgentBlock): boolean {
    return this.seen.has(BlockRelay.key(b));
  }
}

/**
 * The bracket of a tag that opens or closes an envelope agents are handed text
 * in, or a block they act with, inside text someone else wrote: `forum-post`,
 * `new-forum-post`, `cross-session-message`, `swarm-board`/`swarm-…`,
 * `delegate`/`delegate-…` and `clawo-…`. Padding that shows as nothing on screen counts
 * (`</\u200Bforum-post>` is indistinguishable from the real thing to a reader,
 * and a model reads like a reader). Only the bracket is escaped, and only where
 * such a tag starts: these texts routinely carry code, and escaping every `<`
 * would mangle `if (a < b)`.
 */
const AGENT_TAG =
  /<(?=[\p{Cc}\p{Cf}\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]*\/?[\p{Cc}\p{Cf}\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]*(?:new-forum-post|forum-post|cross-session-message|swarm-|delegate(?=[\s/>-])|clawo-))/giu;

export function fenceAgentText(s: string): string {
  return s.replace(AGENT_TAG, '&lt;');
}

/** A value for a double-quoted attribute. */
export function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
