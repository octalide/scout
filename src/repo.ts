import type { RepoName } from './types.ts';

// owner/name of a github remote url in any of its spellings
export function repoOfRemote(url: string): RepoName | undefined {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export function isRepoName(v: unknown): v is RepoName {
  return typeof v === 'string' && /^[\w.-]+\/[\w.-]+$/.test(v);
}

// repo#12, the way scout names an issue or pr everywhere
export const itemKey = (repo: RepoName, n: number): string => `${repo}#${n}`;
