/**
 * Unit tests for the uniform spend cap.
 *
 * The behaviour under test is the one `maxBudgetUsd` never actually had: a cap
 * that applies to every engine, not just the one whose CLI happens to take a
 * --max-budget-usd flag.
 */

import { describe, it, expect } from 'vitest';
import { BudgetExceededError, isBudgetExceeded } from '../budget.js';

const CTX = { session: 'test-session', engine: 'codex' };

describe('isBudgetExceeded', () => {
  it('is false when no cap is configured', () => {
    expect(isBudgetExceeded(99, undefined)).toBe(false);
  });

  it('treats a zero or negative cap as unset rather than as "refuse everything"', () => {
    expect(isBudgetExceeded(1, 0)).toBe(false);
    expect(isBudgetExceeded(1, -5)).toBe(false);
  });

  it('is false below the cap', () => {
    expect(isBudgetExceeded(0.9999, 1)).toBe(false);
  });

  it('is true exactly at the cap', () => {
    expect(isBudgetExceeded(1, 1)).toBe(true);
  });

  it('is true above the cap', () => {
    expect(isBudgetExceeded(1.5, 1)).toBe(true);
  });

  it('is false when spend is not a finite number', () => {
    expect(isBudgetExceeded(Number.NaN, 1)).toBe(false);
  });

  it('is false when the cap is not a finite number', () => {
    expect(isBudgetExceeded(10, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe('BudgetExceededError', () => {
  const err = new BudgetExceededError(CTX, 2.25, 1.5);

  it('carries spend, cap, session and engine', () => {
    expect(err).toMatchObject({
      code: 'BUDGET_EXCEEDED',
      spentUsd: 2.25,
      capUsd: 1.5,
      session: 'test-session',
      engine: 'codex',
    });
  });

  it('names the numbers in the message so the caller can act on it', () => {
    expect(err.message).toMatch(/\$2\.2500 of \$1\.5000/);
    expect(err.message).toMatch(/test-session/);
  });
});
