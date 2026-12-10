import { describe, expect, it } from 'vitest';
import { trimLog } from '../src/log.ts';

describe('trimLog', () => {
  it('keeps error lines with what led up to them, timestamps dropped', () => {
    const raw = Array.from({ length: 60 }, (_, i) => `2026-10-01T12:00:00.0000000Z line ${i}`).concat(['2026-10-01T12:00:00.0000000Z ##[error]boom']).join('\n');
    const out = trimLog(raw, { errors: true }).split('\n');
    expect(out[0]).toBe('… (line 41)');
    expect(out.at(-1)).toBe('##[error]boom');
  });
  it('greps and tails', () => {
    expect(trimLog('a\nb1\nc\nb2', { grep: 'b' })).toBe('b1\nb2');
    expect(trimLog('a\nb\nc', { tail: 2 })).toBe('… 1 earlier lines\nb\nc');
  });
});
