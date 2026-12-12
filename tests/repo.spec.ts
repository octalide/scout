import { describe, expect, it } from 'vitest';
import { isRepoName, namesOf, refName, reposNamed, repoOfRemote } from '../src/repo.ts';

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

describe('issue 48', () => {
  it('names a repository alone, with its owner only where another shares its name', () => {
    const n = namesOf(['octalide/scout', 'briar-systems/mach', 'someone/Scout', 'a/x']);
    expect(['octalide/scout', 'someone/Scout', 'briar-systems/mach', 'a/x'].map((r) => n(r as `${string}/${string}`))).toEqual(['octalide/scout', 'someone/Scout', 'mach', 'x']);
    expect(refName(n, 'briar-systems/mach', 5330)).toBe('mach#5330');
    expect(reposNamed('scout', ['octalide/scout', 'someone/Scout', 'octalide/scout'])).toEqual(['octalide/scout', 'someone/Scout']);
    expect(reposNamed('MACH', ['briar-systems/mach'])).toEqual(['briar-systems/mach']);
  });
});
