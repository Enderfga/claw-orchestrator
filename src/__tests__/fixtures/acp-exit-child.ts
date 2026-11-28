// Starts an `acp` session on the capable fixture agent under an extension whose
// environment marks its removal, prints the agent's pid, and exits without
// stopping the session — as a server that exits right after stopping its sessions.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PersistentAcpSession, registerAcpExtension } from '../../persistent-acp-session.js';
import type { SessionConfig } from '../../types.js';

const [cwd, marker] = process.argv.slice(2);
const agentScript = fileURLToPath(new URL('./acp-capable-agent.mjs', import.meta.url));
registerAcpExtension('exit-child', {
  environment: () => ({ env: { FIXTURE_LINGER: '1' }, dispose: () => fs.writeFileSync(marker, 'removed') }),
});
const s = new PersistentAcpSession({
  name: 'exit-child',
  cwd,
  acpAgent: { name: 'capable', command: process.execPath, args: [agentScript], extension: 'exit-child' },
} as SessionConfig);
await s.start();
process.stdout.write(`${s.pid}\n`);
process.exit(0);
