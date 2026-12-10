import { describe, expect, it } from 'vitest';
import { currentChecks, verdictOf } from '../src/checks.ts';
import { check } from './fixtures.ts';

describe('currentChecks', () => {
  it('lets only the newest run of each workflow speak for a head', () => {
    const checks = [check('build', 'cancelled', 1), check('gate', 'failure', 1), check('build', 'success', 2), check('gate', 'success', 2), { name: 'status', state: 'success' as const }];
    expect(verdictOf(checks)).toBe('failure');
    expect(currentChecks(checks).map((c) => `${c.name}@${c.run ?? '-'}`)).toEqual(['build@2', 'gate@2', 'status@-']);
    expect(verdictOf(currentChecks(checks))).toBe('success');
  });

  it('keeps every workflow whose newest run is still failing', () => {
    const checks = [check('build', 'success', 3), { ...check('lint', 'failure', 4), workflow: 'Lint' }];
    expect(verdictOf(currentChecks(checks))).toBe('failure');
  });
});
