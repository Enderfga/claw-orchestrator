/** The roster a swarm's members are handed says which workers run each turn as a mode or through a command. */
import { describe, it, expect } from 'vitest';
import { renderSwarmRoster } from '../swarm.js';

describe('the swarm roster', () => {
  it("shows a worker's mode or command beside its engine and state", () => {
    const roster = renderSwarmRoster([
      { name: 'coordinator', engine: 'claude', state: 'working', where: '/repo' },
      { name: 'booster', engine: 'agy', state: 'idle', where: '/wt/b', branch: 'clawo/swarm-1/booster', mode: 'boost' },
      { name: 'tester', engine: 'grok', state: 'idle', where: '/wt/t', command: '/best-of-n' },
      { name: 'reader', engine: 'codex', state: 'idle', where: '/repo', readOnly: true, mode: 'review@clawo' },
    ]);
    expect(roster).toContain('- coordinator: claude, working, in /repo\n');
    expect(roster).toContain('- booster: agy, idle, in /wt/b, branch clawo/swarm-1/booster, each turn as mode boost');
    expect(roster).toContain('- tester: grok, idle, in /wt/t, each turn through /best-of-n');
    expect(roster).toContain('- reader: codex, idle, in /repo, read-only, each turn as mode review@clawo');
  });
});
