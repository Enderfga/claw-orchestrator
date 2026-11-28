/**
 * A custom engine whose CLI takes `/commands` in its messages: `commandStyle:
 * 'text'` makes `session_command` and `turnCommand` send them as messages, and
 * a static `commands` list is what `session_command list` shows and checks.
 */

import { describe, it, expect } from 'vitest';
import { PersistentCustomSession } from '../persistent-custom-session.js';
import type { CustomEngineConfig, SessionConfig } from '../types.js';

function session(engine: Partial<CustomEngineConfig>): PersistentCustomSession {
  return new PersistentCustomSession({
    name: 'custom-cmd',
    cwd: process.cwd(),
    customEngine: { name: 'mycli', bin: 'mycli', args: {}, ...engine },
  } as SessionConfig);
}

describe('custom engine commands', () => {
  it('takes no commands unless the config says its messages do', () => {
    const s = session({});
    expect(s.commandStyle).toBeUndefined();
    expect(s.listCommands).toBeUndefined();
  });

  it("lists the config's commands, without their slash, as commands that start a turn", async () => {
    const s = session({
      commandStyle: 'text',
      commands: [{ name: '/review', description: 'Review the diff', args: '<target>' }, { name: 'compact' }],
    });
    expect(s.commandStyle).toBe('text');
    expect(await s.listCommands!()).toEqual([
      { name: 'review', description: 'Review the diff', source: 'custom', args: '<target>', startsTurn: true },
      { name: 'compact', source: 'custom', startsTurn: true },
    ]);
  });

  it('takes commands as messages with no list: any name is sent', () => {
    const s = session({ commandStyle: 'text' });
    expect(s.commandStyle).toBe('text');
    expect(s.listCommands).toBeUndefined();
  });

  it('refuses a config that lists commands its messages cannot take, or names one badly', () => {
    expect(() => session({ commands: [{ name: 'review' }] })).toThrow(/commands need commandStyle 'text'/);
    expect(() => session({ commandStyle: 'rpc' as 'text' })).toThrow(/commandStyle must be 'text'/);
    expect(() => session({ commandStyle: 'text', commands: [{ name: 'two words' }] })).toThrow(
      /a command name must be one word/,
    );
  });
});
