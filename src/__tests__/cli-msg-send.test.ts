/**
 * How `clawo msg send` reads its arguments. Every case ends before the command looks for the agent that runs it,
 * so nothing is sent whoever runs the tests.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
const send = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', CLI, 'msg', 'send', ...args], {
    input: '',
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status, stderr: r.stderr };
};

describe('clawo msg send --re', () => {
  it('takes one value, so the recipient and the text can follow it', () => {
    // The text is read from stdin, which is empty: both arguments were read as such.
    expect(send('--re', 'p00012', 'bob', '-').stderr).toContain('the message is empty');
    expect(send('--re', 'p00012,p00013', '--re', 'p00014', 'bob', '-').stderr).toContain('the message is empty');
  });

  it('refuses what is no message id, and an id left where the text goes', () => {
    expect(send('bob', '--re', 'carol', '-')).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('It takes a message id'),
    });
    expect(send('bob', 'done', '--re', 'p00012', 'p00013')).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("the text would be 'p00013'"),
    });
  });
});
