import { afterEach, describe, expect, it } from 'vitest';
import {
  getGrantSpendSinceSync,
  recordGrantSpend,
  registerGrantAccount,
  resetGrantSpend,
  unregisterGrantAccount,
  __resetGrantSpendTrackerForTests,
} from './grantSpendTracker.js';

afterEach(() => { __resetGrantSpendTrackerForTests(); });

describe('grant spend tracker', () => {
  it('accumulates spend for registered accounts', () => {
    registerGrantAccount(1);
    recordGrantSpend(1, 0.01);
    recordGrantSpend(1, 0.02);
    expect(getGrantSpendSinceSync(1)).toBeCloseTo(0.03, 6);
  });

  it('ignores unregistered accounts and non-positive amounts', () => {
    registerGrantAccount(1);
    recordGrantSpend(2, 5);
    recordGrantSpend(1, 0);
    recordGrantSpend(1, -1);
    expect(getGrantSpendSinceSync(2)).toBe(0);
    expect(getGrantSpendSinceSync(1)).toBe(0);
  });

  it('resets on upstream sync and forgets on unregister', () => {
    registerGrantAccount(1);
    recordGrantSpend(1, 0.7);
    resetGrantSpend(1);
    expect(getGrantSpendSinceSync(1)).toBe(0);
    recordGrantSpend(1, 0.3);
    unregisterGrantAccount(1);
    expect(getGrantSpendSinceSync(1)).toBe(0);
    recordGrantSpend(1, 0.3);
    expect(getGrantSpendSinceSync(1)).toBe(0);
  });

  it('keeps per-account state isolated', () => {
    registerGrantAccount(1);
    registerGrantAccount(2);
    recordGrantSpend(1, 0.5);
    recordGrantSpend(2, 1.5);
    resetGrantSpend(1);
    expect(getGrantSpendSinceSync(1)).toBe(0);
    expect(getGrantSpendSinceSync(2)).toBe(1.5);
  });
});
