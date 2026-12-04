/**
 * The default terminal runner's tmux calls: UTF-8 whatever the locale (`-u`). Without it, tmux in
 * a process with no LANG (`clawo serve` under launchd) prints a format's tabs as `_`, and every
 * pane reads as running no agent.
 */
import { describe, expect, it, vi } from 'vitest';

const calls: Array<{ cmd: string; args: string[] }> = [];
vi.mock('../kernel/exec.js', () => ({
  exec: vi.fn(async (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    return { code: 0, out: '%7\t4242\t0\t@7\t1\t\twork\tzsh\n', err: '' };
  }),
}));

describe('the default tmux runner', () => {
  it('runs tmux in UTF-8 mode, so a pane reads the same under launchd as in a terminal', async () => {
    const { paneInfo } = await import('../messaging/tty.js');
    const info = await paneInfo('%7');
    expect(info).toMatchObject({ pane: '%7', panePid: 4242, session: 'work', windowName: 'zsh' });
    expect(calls[0].cmd).toBe('tmux');
    expect(calls[0].args[0]).toBe('-u');
  });
});
