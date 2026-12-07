/**
 * The standing forum: one per user on a machine (`fm-agents`), the record and
 * transport of every message between agents that are not in one run — clawo's
 * plain sessions in any clawo process, interactive agents in terminal panes,
 * remote agents through an A2A door. A message is a post the runtime wrote,
 * addressed by name (`direct`) and visible to its sender and recipients only.
 */

import { createForum, forumRuntimeAppend, isStandaloneForumId } from '../kernel/forum.js';
import { readMembers } from '../kernel/forum/members.js';
import { memberKey, paneKey, touchPending } from './markers.js';
import { escapeAttr, fenceAgentText } from '../kernel/forum/grammar.js';
import { authorLabel } from '../kernel/forum/render.js';
import type { ForumPost } from '../kernel/forum/types.js';
import { MAX_BODY_CHARS } from '../kernel/forum/types.js';
import type { MessageKind, MessageView } from './types.js';

/** The standing forum's id; `CLAWO_STANDING_FORUM` names another (tests, a second machine-wide group). */
export function standingForumId(): string {
  const id = process.env.CLAWO_STANDING_FORUM;
  return id && isStandaloneForumId(id) ? id : 'fm-agents';
}

const made = new Set<string>();

/** Make the standing forum if it is not there; once per process. */
export function ensureStandingForum(id = standingForumId()): string {
  if (!made.has(id)) {
    createForum(id, { config: { push: 'none' }, looseNames: true });
    made.add(id);
  }
  return id;
}

/** Forget what this process made (tests that move the forum's home). */
export function resetStandingForum(): void {
  made.clear();
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  );
}

export interface MessageInput {
  from: string;
  to: string[];
  text: string;
  kind?: MessageKind;
  summary?: string;
  re?: string[];
  /**
   * Sent by a script, not an agent (`clawo msg send --as <label>` run by no agent): `from` is the
   * label it gave. It reaches its recipients like any message and takes no answer.
   */
  script?: boolean;
  /**
   * A notice from clawo about a job a session delegated (`delegation`): the job's agent. With `wake`,
   * it may start a turn of the idle session it is for (policy.ts), as a message does.
   */
  delegate?: string;
  wake?: boolean;
}

/** Post a message on the forum for the runtime; the post, vouched, in the store before this returns. */
export function postMessage(forumId: string, input: MessageInput): ForumPost {
  ensureStandingForum(forumId);
  const kind = input.kind ?? 'message';
  const to = [...new Set(input.to)].filter((n) => n && n !== input.from);
  if (to.length === 0) throw new Error('A message needs a recipient other than its sender');
  const text = input.text;
  if (!text.trim()) throw new Error('A message needs text');
  const label = to.length > 3 ? `${to.slice(0, 3).join(', ')} +${to.length - 3}` : to.join(', ');
  const head = kind === 'reply' ? 'RE' : kind === 'notice' ? 'INFO' : 'MSG';
  // A message too long for a post body, or with trailing space the body drops, keeps its text in `data`.
  const kept = text.length > MAX_BODY_CHARS || text.trimEnd() !== text;
  const post = forumRuntimeAppend(forumId, {
    from: input.from,
    title: `${head} @${label}: ${input.summary?.trim() || firstLine(text)}`,
    body: text,
    direct: to,
    // A name in the text is not a recipient.
    mentions: false,
    visibility: 'to',
    ...(input.re?.length ? { re: input.re } : {}),
    data: {
      kind,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(kept ? { text } : {}),
      ...(input.script ? { script: true } : {}),
      ...(input.delegate ? { delegate: input.delegate } : {}),
      ...(input.wake ? { wake: true } : {}),
    },
  }).post;
  // What an engine hook looks at before it asks: a message may wait for these members now.
  const members = readMembers(forumId);
  for (const name of post.direct ?? []) {
    touchPending(forumId, memberKey(name));
    const pane = members[name]?.tty?.pane;
    if (pane) touchPending(forumId, paneKey(pane));
  }
  return post;
}

/** Whether the post is clawo's notice that a delegated job ended, one that may start a turn (`MessageInput.wake`). */
export function isDelegateWake(p: ForumPost): boolean {
  return (
    p.from === 'orchestrator' && kindOf(p) === 'notice' && typeof p.data?.delegate === 'string' && p.data?.wake === true
  );
}

/** Whether a script sent the post (`MessageInput.script`): it takes no answer. */
export function isScriptPost(p: ForumPost): boolean {
  return p.data?.script === true;
}

/** The sender as a recipient reads it: a script's label says it is one. */
function senderLabel(forumId: string, p: ForumPost): string {
  return isScriptPost(p) ? `${p.from} (script)` : authorLabel(forumId, p);
}

/** What kind of message a post is (an older post with no kind is a message). */
export function kindOf(p: ForumPost): MessageKind {
  const k = p.data?.kind;
  return k === 'reply' || k === 'notice' ? k : 'message';
}

/** A message's text as its sender wrote it. */
export function textOf(p: ForumPost): string {
  const data = p.data ?? {};
  if (typeof data.text === 'string') return data.text;
  return kindOf(p) === 'reply' && !p.body ? p.title : p.body;
}

export function viewOfMessage(p: ForumPost, read: boolean): MessageView {
  const summary = p.data?.summary;
  return {
    id: p.id,
    from: p.from,
    to: p.direct ?? p.to,
    text: textOf(p),
    ...(typeof summary === 'string' ? { summary } : {}),
    kind: kindOf(p),
    re: p.re,
    timestamp: p.ts,
    read,
    ...(isScriptPost(p) ? { script: true } : {}),
  };
}

/** The line under what a member is handed, saying how it answers. */
export function answerHint(ids: string[], by: 'block' | 'cli'): string {
  const id = ids[ids.length - 1] ?? 'pNNNNN';
  if (by === 'cli') {
    return `To answer, run: clawo msg reply ${id} "your answer". To write to anyone: clawo msg send <name> "text" (clawo msg who lists who is here).`;
  }
  // The examples are code: an agent that quotes this line has not answered.
  return `To answer, write \`<new-forum-post re="${id}">your answer</new-forum-post>\` in your reply (without the backticks); it goes back to the sender. To write to someone else: \`<new-forum-post to="name">text</new-forum-post>\`.`;
}

/**
 * Messages as a member is handed them. A clawo session gets each in a `<cross-session-message>`
 * envelope (it answers with a reply block, and its runtime reads the envelope), then one line on
 * how to answer. An agent in a terminal gets them as plainly as a person would write them — one
 * header line each, `[from <name> · <id>]`, then the text, and a short line on how to answer: its
 * own socket or input box shows them as they are, and an envelope inside Claude Code's own would
 * be noise. A block or envelope a sender wrote is shown, not acted on (fenced), and a sender's name
 * is the one the runtime posted under.
 */
export function renderMessages(forumId: string, posts: ForumPost[], by: 'block' | 'cli'): string {
  if (by === 'cli') return renderPlain(forumId, posts);
  const parts = posts.map((p) => {
    const summary = p.data?.summary;
    const attrs = [
      `from="${escapeAttr(senderLabel(forumId, p))}"`,
      `id="${escapeAttr(p.id)}"`,
      ...(typeof summary === 'string' && summary ? [`summary="${escapeAttr(summary)}"`] : []),
      ...(p.re.length ? [`re="${escapeAttr(p.re.join(' '))}"`] : []),
      ...(kindOf(p) !== 'message' ? [`kind="${kindOf(p)}"`] : []),
    ];
    return `<cross-session-message ${attrs.join(' ')}>\n${fenceAgentText(textOf(p))}\n</cross-session-message>`;
  });
  const answerable = posts.filter((p) => !isScriptPost(p));
  // A script takes no answer: no line on how to answer it.
  return answerable.length
    ? `${parts.join('\n\n')}\n${answerHint(
        answerable.map((p) => p.id),
        by,
      )}`
    : parts.join('\n\n');
}

/** Messages for an agent in a terminal: a header line each, the text, and how to answer. */
function renderPlain(forumId: string, posts: ForumPost[]): string {
  const parts = posts.map((p) => {
    const kind = kindOf(p);
    const who = kind === 'notice' ? 'clawo' : senderLabel(forumId, p);
    const head = `[${kind === 'reply' ? 'reply from' : kind === 'notice' ? 'notice from' : 'from'} ${who} · ${p.id}${p.re.length ? ` re ${p.re.join(' ')}` : ''}]`;
    return `${head} ${fenceAgentText(textOf(p).trim())}`;
  });
  const answerable = posts.filter((p) => kindOf(p) !== 'notice' && !isScriptPost(p));
  const last = answerable[answerable.length - 1];
  return last ? `${parts.join('\n\n')}\n(reply: clawo msg reply ${last.id} "…")` : parts.join('\n\n');
}
