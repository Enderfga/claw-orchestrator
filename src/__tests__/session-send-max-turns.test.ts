/**
 * A Claude turn that runs out of `--max-turns` ends with a result event of subtype
 * `error_max_turns` and no `result` text. Its error must say so, not repeat the
 * progress the turn had streamed, which reads as if that text were the failure.
 *
 * Kept offline: a Node fixture stands in for the `claude` CLI through the public
 * `launcher` option and speaks just enough stream-json to start a session.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-max-turns-'));
const saved = { sessions: process.env.CLAWO_SESSIONS_DIR, runs: process.env.CLAWO_RUNS_DIR };
process.env.CLAWO_SESSIONS_DIR = path.join(tmp, 'sessions');
process.env.CLAWO_RUNS_DIR = path.join(tmp, 'runs');

const FIXTURE = `
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
const mode = process.argv[2];
const id = randomUUID();
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: id });
createInterface({ input: process.stdin }).on('line', (line) => {
  if (JSON.parse(line).type !== 'user') return;
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Checked two sources so far.' }] } });
  if (mode === 'max-turns') {
    emit({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 30, session_id: id });
  } else {
    const errors = mode === 'reason' ? ['[ede_diagnostic] result_type=user', 'Subscription access is disabled.'] : undefined;
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors, session_id: id });
  }
});
`;

interface Tool {
  name: string;
  execute: (id: string, params: Record<string, unknown>) => Promise<{ details: Record<string, unknown> }>;
}

let tools: Tool[] = [];
const fixture = path.join(tmp, 'fake-claude.mjs');
const tool = (name: string) => tools.find((t) => t.name === name)!;

beforeAll(async () => {
  fs.writeFileSync(fixture, FIXTURE);
  const { default: plugin } = await import('../index.js');
  const api = {
    pluginConfig: {},
    logger: { info: () => {}, error: () => {}, warn: () => {} },
    registerTool: (def: Tool) => tools.push(def),
    on: () => {},
    registerHttpRoute: () => {},
    registerService: () => {},
  };
  (plugin as unknown as { register: (a: unknown) => void }).register(api);
});

afterAll(() => {
  tools = [];
  for (const [k, v] of [
    ['CLAWO_SESSIONS_DIR', saved.sessions],
    ['CLAWO_RUNS_DIR', saved.runs],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function sendOnce(mode: 'max-turns' | 'other-error' | 'reason', maxTurns?: number) {
  const name = `turns-${mode}-${maxTurns ?? 0}`;
  await tool('session_start').execute('start', {
    name,
    engine: 'claude',
    cwd: tmp,
    noSessionPersistence: true,
    ...(maxTurns ? { maxTurns } : {}),
    launcher: [process.execPath, fixture, mode],
  });
  try {
    return (await tool('session_send').execute('send', { name, message: 'test', timeout: 10_000 })).details;
  } finally {
    await tool('session_stop')
      .execute('stop', { name })
      .catch(() => undefined);
  }
}

describe('session_send when a Claude turn stops at its max-turns limit', () => {
  it('names the limit in the error and keeps the streamed text as output', async () => {
    const r = await sendOnce('max-turns', 30);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('the turn reached its max-turns limit (30) and stopped before it finished');
    expect(r.output).toBe('Checked two sources so far.');
  }, 30_000);

  it('names the limit without a number when the session set none', async () => {
    const r = await sendOnce('max-turns');
    expect(r.error).toBe('the turn reached its max-turns limit and stopped before it finished');
  }, 30_000);

  it("gives the reason in the result's errors, and keeps the streamed text as output", async () => {
    const r = await sendOnce('reason');
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Subscription access is disabled.');
    expect(r.output).toBe('Checked two sources so far.');
  }, 30_000);

  it('leaves the error of another failed turn with no text of its own as before', async () => {
    const r = await sendOnce('other-error', 30);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Checked two sources so far.');
  }, 30_000);
});
