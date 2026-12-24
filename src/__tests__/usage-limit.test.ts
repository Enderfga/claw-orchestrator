/**
 * One classification of a usage-limit failure for every engine. The shapes are
 * the engines' own: grok's refusal and log line captured from grok 1.0.92 on
 * 2026-11-29 with its free tier spent, Claude Code's refused turn as measured
 * on 2.1.322, codex's and agy's messages from the strings of codex 0.172.0 and
 * agy 1.5.19, codex-app's error codes from `codex app-server generate-ts`,
 * Cursor's server error codes from cursor-agent 2026.11.22, and the provider
 * errors OpenCode and ACP agents relay.
 */
import { describe, it, expect } from 'vitest';
import { classifyUsageLimit, parseResetTime, usageLimitKind } from '../usage-limit.js';
import { classifyClaudeError } from '../claude-goal-session.js';
import { classifyTurnError } from '../turn-goal-session.js';

const NOW = Date.parse('2026-11-29T01:00:00Z');

describe('classifyUsageLimit', () => {
  it('reads grok’s refused turn, and the refusal grok logged when its own words say less', () => {
    // `grok -p --output-format streaming-json`, free tier spent: this error line, exit 1.
    const refusal =
      'You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build';
    expect(classifyUsageLimit('grok', { text: refusal })).toEqual({ kind: 'usage', message: refusal });

    const logged =
      "API error (status 429 Too Many Requests): subscription:free-usage-exhausted: You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 601197/600000.";
    const seen: number[] = [];
    const session = { usageLimitSince: (since: number) => (seen.push(since), logged) };
    const limit = classifyUsageLimit('grok', {
      text: 'Grok exited with code 1 and no JSON result',
      session,
      since: NOW,
    });
    expect(limit?.kind).toBe('usage');
    expect(limit?.message).toBe(logged);
    expect(seen).toEqual([NOW]);
    // Without a refusal in the log, an exit is just an exit.
    expect(
      classifyUsageLimit('grok', {
        text: 'Grok exited with code 1',
        session: { usageLimitSince: () => undefined },
        since: NOW,
      }),
    ).toBeUndefined();
  });

  it("reads Claude Code's refused turn, with the reset its rate_limit_event gave", () => {
    const resetsAt = Date.parse('2026-12-01T03:00:00Z');
    const event = {
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error: 'usage_limit_reached',
      api_error_status: 429,
      result: "You've hit your weekly limit",
    };
    expect(
      classifyUsageLimit('claude', {
        text: "You've hit your weekly limit",
        event,
        session: { accountUsage: { limited: true, resetsAt } },
      }),
    ).toEqual({ kind: 'usage', message: "You've hit your weekly limit", resetsAt: '2026-12-01T03:00:00.000Z' });
    // The older CLIs' epoch after a bar.
    expect(classifyUsageLimit('claude', { text: 'Claude AI usage limit reached|1764460800' })).toEqual({
      kind: 'usage',
      message: 'Claude AI usage limit reached|1764460800',
      resetsAt: new Date(1764460800 * 1000).toISOString(),
    });
    // An API key's throttle: HTTP 429 with a rate_limit_error.
    const throttled = classifyUsageLimit('claude', {
      text: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
      event: { is_error: true, api_error_status: 429, result: 'API Error: 429 …rate_limit_error…' },
    });
    expect(throttled?.kind).toBe('rate');
  });

  it("reads codex's limits and the reset time it prints in local time", () => {
    const dated =
      "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Dec 1st, 2026 3:00 PM.";
    expect(classifyUsageLimit('codex', { text: dated, now: NOW })).toEqual({
      kind: 'usage',
      message: dated,
      resetsAt: new Date(2026, 11, 1, 15, 0).toISOString(),
    });
    for (const text of [
      "You've hit your usage limit for gpt-5.5-codex. Switch to another model now, or try again later.",
      'Quota exceeded. Check your plan and billing details.',
      'Your workspace is out of credits. Add credits to continue.',
      'You hit your spend cap set in your workspace. Increase your spend cap to continue.',
    ]) {
      expect(classifyUsageLimit('codex', { text })?.kind, text).toBe('usage');
    }
    expect(
      classifyUsageLimit('codex', { text: 'exceeded retry limit, last status: 429 Too Many Requests' })?.kind,
    ).toBe('rate');
  });

  it("reads codex-app's error code, and only the code of this turn", () => {
    const at = new Date(NOW + 5_000).toISOString();
    const message =
      "You've hit your usage limit. To get more access now, send a request to your admin or try again at 3:05 PM.";
    const limit = classifyUsageLimit('codex-app', {
      text: 'Codex app-server turn failed',
      session: { lastError: { message, code: 'usageLimitExceeded', at } },
      since: NOW,
      now: NOW,
    });
    expect(limit?.kind).toBe('usage');
    expect(limit?.message).toBe(message);
    const reset = new Date(limit!.resetsAt!);
    expect([reset.getHours(), reset.getMinutes()]).toEqual([15, 5]);
    expect(reset.getTime()).toBeGreaterThan(NOW);
    expect(
      classifyUsageLimit('codex-app', {
        text: 'Codex app-server turn failed',
        session: { lastError: { message: 'slow down', code: 'rateLimitExceeded', at } },
        since: NOW,
      })?.kind,
    ).toBe('rate');
    // An error from an earlier turn says nothing of this one.
    expect(
      classifyUsageLimit('codex-app', {
        text: 'Codex app-server turn failed',
        session: { lastError: { message, code: 'usageLimitExceeded', at: new Date(NOW - 60_000).toISOString() } },
        since: NOW,
      }),
    ).toBeUndefined();
    // A model at capacity is not a usage limit.
    expect(
      classifyUsageLimit('codex-app', {
        text: 'Codex app-server turn failed: Selected model is at capacity. Please try a different model.',
        session: { lastError: { message: 'at capacity', code: 'serverOverloaded', at } },
        since: NOW,
      }),
    ).toBeUndefined();
  });

  it("reads agy's, Cursor's, OpenCode's and ACP agents' limits", () => {
    const cases: Array<[Parameters<typeof classifyUsageLimit>[0], string, 'usage' | 'rate']> = [
      ['agy', 'You have exhausted your quota on this model.', 'usage'],
      [
        'agy',
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 111h1m51s.',
        'usage',
      ],
      ['agy', "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", 'usage'],
      ['agy', 'RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota).', 'rate'],
      ['agy', 'Error 429: RATE_LIMIT_EXCEEDED', 'rate'],
      ['cursor', "PRO_USER_USAGE_LIMIT: You've hit your usage limit for this billing cycle", 'usage'],
      ['cursor', 'FREE_USER_RATE_LIMIT_EXCEEDED', 'rate'],
      ['cursor', '[resource_exhausted] Too many requests', 'rate'],
      [
        'opencode',
        'Rate limit reached for gpt-4.1 in organization org-x on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 2.5s.',
        'rate',
      ],
      ['opencode', 'You exceeded your current quota, please check your plan and billing details.', 'usage'],
      ['opencode', 'Your credit balance is too low to access the Anthropic API.', 'usage'],
      [
        'acp',
        "Error code: 429 - {'error': {'message': 'Your account org-x request reached organization max RPM: 3, please try again after 1 seconds', 'type': 'rate_limit_reached_error'}}",
        'rate',
      ],
    ];
    // A limit reached that names the account's allowance, as a provider words it.
    cases.push(
      ['opencode', 'Plan limit reached. Upgrade your plan to continue.', 'usage'],
      ['acp', 'Credit limit reached for this workspace.', 'usage'],
      ['acp', 'Monthly spending limit reached', 'usage'],
      // agy 1.5.32 names a third-party model's exhausted allowance this way, and treats it as hard exhaustion.
      ['agy', 'third-party quota reached', 'usage'],
    );
    for (const [engine, text, kind] of cases) expect(classifyUsageLimit(engine, { text })?.kind, text).toBe(kind);
    // agy's weekly allowance names when it lifts as one run of units (issue #205).
    expect(classifyUsageLimit('agy', { text: cases[1][1], now: NOW })?.resetsAt).toBe(
      new Date(NOW + (111 * 3600 + 60 + 51) * 1000).toISOString(),
    );
    expect(classifyUsageLimit('opencode', { text: cases[8][1], now: NOW })?.resetsAt).toBe(
      new Date(NOW + 2_500).toISOString(),
    );
    expect(classifyUsageLimit('acp', { text: cases[11][1], now: NOW })?.resetsAt).toBe(
      new Date(NOW + 1_000).toISOString(),
    );
  });

  it('leaves alone the failures that are not usage limits', () => {
    for (const text of [
      'Context limit reached · /compact or /clear to continue',
      'Prompt is too long',
      'Reached maximum number of turns (10)',
      'Invalid API key · Please run /login',
      'ENOSPC: disc quota exceeded',
      // EDQUOT as Linux words it, and as macOS does.
      'failed to write file: Disk quota exceeded (os error 122)',
      'Disc quota exceeded (os error 69)',
      'Disk quota reached for /var/tmp',
      // Limits of something other than the account, in engines' and tools' words.
      'OS file watch limit reached',
      'Tool call limit reached',
      // grok's own turn cap (the string is in the grok 1.0.92 binary).
      'max-turns limit reached, stopping',
      'error_max_turns',
      'socket hang up',
      'Timeout waiting for Antigravity response',
      'Our servers are experiencing high traffic right now, please try again in a minute.',
      '',
    ]) {
      for (const engine of ['claude', 'codex', 'agy', 'grok', 'cursor', 'opencode', 'acp'] as const) {
        expect(classifyUsageLimit(engine, { text }), `${engine}: ${text}`).toBeUndefined();
      }
    }
    // A Claude turn that failed for another reason, with no usage word in it.
    expect(
      classifyUsageLimit('claude', {
        text: 'There is an issue with the selected model',
        event: { is_error: true, api_error_status: 404 },
        session: { accountUsage: { limited: false } },
      }),
    ).toBeUndefined();
  });
});

describe('parseResetTime', () => {
  it('reads spans, ISO times, and a clock time that has passed as tomorrow', () => {
    expect(parseResetTime('resets in 2h 30m', NOW)).toBe(new Date(NOW + 9_000_000).toISOString());
    expect(parseResetTime('try again in 4 days 2 hours 3 minutes', NOW)).toBe(
      new Date(NOW + 4 * 86_400_000 + 2 * 3_600_000 + 3 * 60_000).toISOString(),
    );
    expect(parseResetTime('Resets in 111h1m51s.', NOW)).toBe(new Date(NOW + 399_711_000).toISOString());
    expect(parseResetTime('Resets in 4m30s', NOW)).toBe(new Date(NOW + 270_000).toISOString());
    expect(parseResetTime('limit resets at 2026-12-03T07:03:24Z', NOW)).toBe('2026-12-03T07:03:24.000Z');
    const early = new Date(NOW);
    early.setHours(0, 30, 0, 0);
    const tomorrow = parseResetTime('try again at 12:30 AM.', early.getTime() + 60_000)!;
    expect(new Date(tomorrow).getTime() - early.getTime()).toBe(86_400_000);
    expect(parseResetTime('try again later', NOW)).toBeUndefined();
  });
});

describe('the goal classifiers read limits the same way', () => {
  it('map every engine’s limit to usageLimitExceeded, and a context limit to nothing', () => {
    for (const text of [
      'You’ve reached your free Grok Build usage limit for now.',
      'You have exhausted your quota on this model.',
      "You've hit your usage limit. Upgrade to Plus to continue using Codex",
      'PRO_USER_USAGE_LIMIT',
    ]) {
      expect(classifyTurnError(text), text).toBe('usageLimitExceeded');
      expect(classifyClaudeError(text), text).toBe('usageLimitExceeded');
    }
    expect(usageLimitKind('Context limit reached · /compact or /clear to continue')).toBeUndefined();
    expect(classifyClaudeError('Context limit reached · /compact or /clear to continue')).toBeNull();
  });
});

describe('a 429 in a failure text', () => {
  it('is a throttle where it is a status, and not where it is any other number', () => {
    for (const text of [
      '429',
      '429 status code (no body)',
      'API Error: 429 {',
      'Error code: 429 - {',
      'status code 429',
      'HTTP/1.1 429',
      '{"statusCode":429}',
      'last status: 429 Too Many Requests',
      'the server responded with 429',
      'warning: x\n429 {"error":{}}',
      'warning: x\n  429: Client Error',
      'Unexpected server response: 429',
      'Request failed: 429',
      'API returned a 429',
      'the endpoint returned 429',
      'got 429 from upstream',
      'received a 429 response',
      'API Error: Request rejected (429)',
      'Request failed (429): Provider overloaded',
      'Model request failed: [429] busy',
      'POST https://api.example.com: 429 {"error":{}}',
    ]) {
      expect(usageLimitKind(text), text).toBe('rate');
    }
    for (const text of [
      'Process exited with code 1: TypeError at foo.js:429:12',
      'max_tokens: 429 > 128',
      'request id 429',
      'Error: unexpected token\n  428 | const a = {\n> 429 | }',
      'Tests: 3 failed | 429 passed',
      'Tests  429 failed (429)',
      '1 failing\n  429 passing (3s)',
      'the query returned 429 rows',
    ]) {
      expect(usageLimitKind(text), text).toBeUndefined();
    }
  });

  it('names the line that says the limit, not a warning printed before it', () => {
    const limit = classifyUsageLimit('cursor', {
      text: "warning: on macOS the 'workspace' sandbox profile does not block network access\nError: You've reached your usage limit for now. Resets in 2h.",
      now: NOW,
    });
    expect(limit?.message).toBe("Error: You've reached your usage limit for now. Resets in 2h.");
  });
});
