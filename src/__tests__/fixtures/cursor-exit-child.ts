// Starts a turn on a `cursor` session whose agent (CURSOR_BIN) hangs, stops the session and exits before the
// agent's exit is reported — as a server that exits right after stopping its sessions.
import fs from 'node:fs';
import os from 'node:os';
import { PersistentCursorSession } from '../../persistent-cursor-session.js';
import type { SessionConfig } from '../../types.js';

const ours = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('claw-cursor-'));
const s = new PersistentCursorSession({
  name: 'exit-child',
  cwd: process.argv[2],
  agents: { helper: { description: 'helps', prompt: 'help' } },
} as SessionConfig);
await s.start();
s.send('hang', { waitForComplete: true }).catch(() => undefined);
while (!s.pid) await new Promise((r) => setTimeout(r, 20));
process.stdout.write(`${ours().length}\n`);
s.stop();
process.exit(0);
