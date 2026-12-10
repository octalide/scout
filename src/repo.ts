// owner/name, as github spells a repository
export type RepoName = `${string}/${string}`;

// owner/name of a github remote url in any of its spellings
export function repoOfRemote(url: string): RepoName | undefined {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export function isRepoName(v: unknown): v is RepoName {
  return typeof v === 'string' && /^[\w.-]+\/[\w.-]+$/.test(v);
}
