import type { RepoName } from './types.ts';

// owner/name of a github remote url in any of its spellings
export function repoOfRemote(url: string): RepoName | undefined {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export function isRepoName(v: unknown): v is RepoName {
  return typeof v === 'string' && /^[\w.-]+\/[\w.-]+$/.test(v);
}

// owner/repo#12, an issue or pr's identity wherever scout keys one
export const itemKey = (repo: RepoName, n: number): string => `${repo}#${n}`;

// a repository's name without its owner
export const shortName = (repo: RepoName): string => repo.slice(repo.indexOf('/') + 1);

// how one view names repositories: by name alone, the owner kept where another in the view shares the name
export type Names = (repo: RepoName) => string;

export function namesOf(repos: Iterable<RepoName>): Names {
  const owners = new Map<string, Set<string>>();
  for (const r of repos) {
    const key = shortName(r).toLowerCase();
    owners.set(key, (owners.get(key) ?? new Set()).add(r.toLowerCase()));
  }
  return (repo) => ([...(owners.get(shortName(repo).toLowerCase()) ?? [])].some((r) => r !== repo.toLowerCase()) ? repo : shortName(repo));
}

// an issue or pr as scout shows it: repo#12, or owner/repo#12 where its name is shared
export const refName = (names: Names, repo: RepoName, n: number): string => `${names(repo)}#${n}`;

// the repositories a name may mean among those known: itself when it is owner/name, else every one by that name
export function reposNamed(name: string, known: Iterable<RepoName>): RepoName[] {
  if (isRepoName(name)) return [name];
  const want = name.toLowerCase();
  const out = new Map<string, RepoName>();
  for (const r of known) if (shortName(r).toLowerCase() === want) out.set(r.toLowerCase(), r);
  return [...out.values()];
}
