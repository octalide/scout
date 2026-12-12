import { type Names, refName } from './repo.ts';
import type { Scope, Subscription } from './types.ts';

// a scope as a tool spells it: repo, issue 12, pr 14, branch main, run 123, tag v1.*, release
export function parseScope(text: string | undefined): Scope {
  const t = (text ?? 'repo').trim() || 'repo';
  const [kind = 'repo', ...rest] = t.split(/\s+/);
  const arg = rest.join(' ').replace(/^#/, '');
  const n = Number(arg);
  switch (kind) {
    case 'repo':
    case 'release':
      return { kind };
    case 'issue':
    case 'pr':
      if (!Number.isInteger(n) || n <= 0) throw new Error(`scope ${kind} takes a number: ${kind} 12`);
      return { kind, number: n };
    case 'run':
      if (!Number.isInteger(n) || n <= 0) throw new Error('scope run takes a run id: run 123');
      return { kind, id: n };
    case 'branch':
      if (!arg) throw new Error('scope branch takes a name: branch main');
      return { kind, name: arg };
    case 'tag':
      if (!arg) throw new Error('scope tag takes a glob: tag v1.*');
      return { kind, glob: arg };
    default:
      throw new Error(`unknown scope ${kind}: repo, issue <n>, pr <n>, branch <name>, run <id>, tag <glob> or release`);
  }
}

export function describeScope(s: Pick<Subscription, 'scope' | 'repo'>, names: Names): string {
  const sc = s.scope;
  const repo = names(s.repo);
  switch (sc.kind) {
    case 'repo':
      return repo;
    case 'release':
      return `${repo} releases`;
    case 'issue':
      return refName(names, s.repo, sc.number);
    case 'pr':
      return `${repo} pr #${sc.number}`;
    case 'branch':
      return `${repo} branch ${sc.name}`;
    case 'run':
      return `${repo} run ${sc.id}`;
    case 'tag':
      return `${repo} tag ${sc.glob}`;
  }
}
