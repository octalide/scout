import { describe, expect, it } from 'vitest';
import { isRepoName, repoOfRemote } from '../src/repo.ts';

describe('repoOfRemote', () => {
  it('reads ssh and https remotes', () => {
    expect(repoOfRemote('git@github.com:octalide/scout.git')).toBe('octalide/scout');
    expect(repoOfRemote('https://github.com/octalide/scout')).toBe('octalide/scout');
    expect(repoOfRemote('https://gitlab.com/a/b')).toBeUndefined();
  });
  it('checks owner/name', () => {
    expect(isRepoName('octalide/scout')).toBe(true);
    expect(isRepoName('scout')).toBe(false);
  });
});
