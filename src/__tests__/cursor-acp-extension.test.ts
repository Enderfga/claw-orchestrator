/**
 * The `cursor` ACP preset's extension: the todo list Cursor sends as
 * `cursor/update_todos` and `cursor/create_plan` read as the session's plan,
 * and the config directory of the session's own the process runs on, so a
 * model `cursor-agent acp` selects never lands in the user's `cli-config.json`
 * or `acp-config.json`.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cursorAcpExtension, cursorCreatedPlan, cursorTodos } from '../cursor-acp-extension.js';
import { resolveAcpAgent } from '../engine-presets.js';

const savedDir = process.env.CURSOR_CONFIG_DIR;
const made: string[] = [];

afterEach(() => {
  if (savedDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
  else process.env.CURSOR_CONFIG_DIR = savedDir;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('cursor ACP extension', () => {
  it('reads the todo list as the plan, merging by id when Cursor says merge', () => {
    const first = cursorTodos(
      {
        toolCallId: 'c1',
        todos: [
          { id: 'a', content: 'write hello.txt', status: 'in_progress' },
          { id: 'b', content: 'check it', status: 'pending' },
        ],
        merge: false,
      },
      undefined,
    );
    expect(first?.entries.map((e) => [e.id, e.status])).toEqual([
      ['a', 'in_progress'],
      ['b', 'pending'],
    ]);
    const merged = cursorTodos(
      {
        todos: [
          { id: 'a', content: 'write hello.txt', status: 'completed' },
          { id: 'c', content: 'commit', status: 'pending' },
        ],
        merge: true,
      },
      first!.entries,
    );
    expect(merged?.entries.map((e) => [e.id, e.status])).toEqual([
      ['a', 'completed'],
      ['b', 'pending'],
      ['c', 'pending'],
    ]);
    expect(cursorTodos({ todos: [{ id: 'z', content: 'only', status: 'pending' }] }, first!.entries)?.entries).toEqual([
      { id: 'z', content: 'only', status: 'pending' },
    ]);
    expect(cursorTodos({ nothing: true }, undefined)).toBeUndefined();
  });

  it("reads a created plan's todos, then its phases', and the plan document", () => {
    const created = cursorCreatedPlan({
      name: 'Hello file',
      overview: 'Create hello.txt',
      plan: '# Plan\n\n1. write',
      todos: [{ id: '1', content: 'one', status: 'pending' }],
      phases: [{ name: 'later', todos: [{ id: '2', content: 'two', status: 'pending' }] }],
    });
    expect(created?.entries.map((e) => e.content)).toEqual(['one', 'two']);
    expect(created?.text).toBe('Hello file\n\nCreate hello.txt\n\n# Plan\n\n1. write');
    expect(cursorCreatedPlan({ plan: '# no todos' })).toEqual({ entries: [], text: '# no todos' });
    expect(cursorCreatedPlan({ toolCallId: 'x' })).toBeUndefined();
  });

  it("runs the process on a directory of its own, where the model files are copies, not the user's", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-acp-home-'));
    made.push(home);
    fs.writeFileSync(path.join(home, 'cli-config.json'), '{"model":{"modelId":"auto-smart"}}');
    fs.writeFileSync(path.join(home, 'acp-config.json'), '{"selectedModelVariantId":"auto"}');
    fs.mkdirSync(path.join(home, 'acp-sessions'));
    process.env.CURSOR_CONFIG_DIR = home;

    const own = cursorAcpExtension.environment!()!;
    const dir = own.env.CURSOR_CONFIG_DIR;
    expect(dir).not.toBe(home);
    for (const file of ['cli-config.json', 'acp-config.json']) {
      expect(fs.lstatSync(path.join(dir, file)).isSymbolicLink()).toBe(false);
      fs.writeFileSync(path.join(dir, file), '{"model":"composer-2.5"}');
    }
    expect(fs.readFileSync(path.join(home, 'cli-config.json'), 'utf8')).toContain('auto-smart');
    expect(fs.readFileSync(path.join(home, 'acp-config.json'), 'utf8')).toContain('"auto"');
    // Sessions go through the link, so a later process loads them.
    expect(fs.lstatSync(path.join(dir, 'acp-sessions')).isSymbolicLink()).toBe(true);
    own.dispose();
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(home, 'acp-sessions'))).toBe(true);
  });

  it('is what the cursor preset names', () => {
    expect(resolveAcpAgent('cursor')?.extension).toBe('cursor');
  });
});
