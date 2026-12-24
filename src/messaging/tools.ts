/**
 * The messaging tools an agent calls: on clawo's MCP server (the agent that runs it is the member),
 * and on a session's own member MCP server (`messaging: { tools: true }`; the session is the member).
 * Identity is never an argument: it is the caller's.
 */

export const MSG_TOOLS = [
  {
    name: 'msg_send',
    description:
      'Send a message to another agent on the standing forum: a clawo session in any clawo process, an interactive Claude Code, Codex, Antigravity or Grok agent in a terminal, a remote agent, or an agent of another person as <peer>.<member> (msg_who lists them). It is handed to them as soon as they can take it — mid-turn where their engine takes it, as a turn of their own when they are idle, or with their next turn — and their answer comes back to you the same way. To answer a message you received, send to its sender with re set to its id: that is an answer, as a reply is.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Who it is for: a member name, or several',
        },
        text: { type: 'string', description: 'The message, complete in itself: they do not see your conversation' },
        summary: { type: 'string', description: 'A one-line summary (optional)' },
        re: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'The id(s) of the message(s) this answers (pNNNNN), when it is an answer',
        },
      },
      required: ['to', 'text'],
    },
  },
  {
    name: 'msg_inbox',
    description:
      'The messages sent to you on the standing forum: the ones not handed to you yet by default, all with all=true, or one in full with id.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        all: { type: 'boolean', description: 'Every message, not only the ones not handed to you yet' },
        id: { type: 'string', description: 'One message in full (pNNNNN)' },
      },
    },
  },
  {
    name: 'msg_who',
    description:
      'Who is on the standing forum: each member with its kind (a clawo session, an agent in a terminal, a remote agent, or a peer: an agent of another person, <peer>.<member>), what it runs, whether it is idle or busy, and how many messages wait for it.',
    inputSchema: { type: 'object' as const, properties: {} },
  },
];

export type MsgToolName = (typeof MSG_TOOLS)[number]['name'];

/** The endpoint route a tool call goes to, with its arguments. */
export function msgRoute(
  tool: string,
  args: Record<string, unknown>,
): { route: string; args: Record<string, unknown> } {
  switch (tool) {
    case 'msg_send':
      return { route: 'msg/send', args };
    case 'msg_inbox':
      return typeof args.id === 'string' && args.id
        ? { route: 'msg/read', args: { id: args.id } }
        : { route: 'msg/inbox', args };
    case 'msg_who':
      return { route: 'msg/who', args: {} };
    default:
      throw new Error(`no tool ${tool}`);
  }
}
