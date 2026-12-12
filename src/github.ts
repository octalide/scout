// one http exchange as scout needs it; the mod hands in the engine's fetch, a test its own
export type Http = (url: string, init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number; redirect?: 'manual' }) => Promise<{ status: number; headers: Record<string, string>; text: string }>;

export type TokenSource = () => Promise<string>;

export type Rate = { remaining: number; limit: number; resetAt: number };

export class GitHubError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export type Conditional<T> = { changed: boolean; body: T };

type Cached = { etag: string; body: unknown };

const API = 'https://api.github.com';

// rest and graphql. a conditional get keeps the last body per path, so an unchanged resource answers 304, costs no
// quota and hands back what it held
export class GitHub {
  // by the pool github counts the request against (core, graphql, ...)
  readonly rates: Record<string, Rate> = {};
  private token?: string;
  private readonly cache = new Map<string, Cached>();
  private readonly http: Http;
  private readonly tokens: TokenSource;

  constructor(http: Http, tokens: TokenSource) {
    this.http = http;
    this.tokens = tokens;
  }

  async get<T>(path: string): Promise<T> {
    return JSON.parse((await this.request(path, {})).text) as T;
  }

  async conditional<T>(path: string): Promise<Conditional<T>> {
    const held = this.cache.get(path);
    const res = await this.request(path, held ? { 'if-none-match': held.etag } : {});
    if (res.status === 304 && held) return { changed: false, body: held.body as T };
    const body = JSON.parse(res.text) as T;
    const etag = res.headers['etag'];
    if (etag) this.cache.set(path, { etag, body });
    return { changed: true, body };
  }

  async text(path: string): Promise<string> {
    return (await this.request(path, {})).text;
  }

  // a body github serves by redirect (a job's log). each hop is followed by hand: one on the api keeps the token, and the
  // signed location on another host is read without it, so the token never leaves for that host
  async redirected(path: string): Promise<string> {
    let res = await this.request(path, {}, { redirect: 'manual' });
    for (let hop = 0; hop < 5; hop++) {
      const location = res.headers['location'];
      if (res.status < 300 || res.status >= 400 || !location) return res.text;
      if (location.startsWith(`${API}/`)) {
        res = await this.request(location.slice(API.length + 1), {}, { redirect: 'manual' });
        continue;
      }
      res = await this.http(location, { method: 'GET', headers: { 'user-agent': 'scout' }, timeoutMs: 60_000, redirect: 'manual' });
      if (res.status >= 400) throw new GitHubError(`GET ${path}: redirect answered http ${res.status}`, res.status);
    }
    throw new GitHubError(`GET ${path}: too many redirects`, 310);
  }

  // where a path redirects, read from one hop and never followed: undefined when it answers in place. not found and
  // gone answer undefined too, other failures throw
  async location(path: string): Promise<string | undefined> {
    try {
      const res = await this.request(path, {}, { redirect: 'manual' });
      return res.status >= 300 && res.status < 400 ? res.headers['location'] : undefined;
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 410)) return undefined;
      throw e;
    }
  }

  // partial takes what resolved despite not-found errors, the field that did not resolve coming back null
  async graphql<T>(query: string, variables: Record<string, unknown>, opts: { partial?: boolean } = {}): Promise<T> {
    const res = await this.request('graphql', { 'content-type': 'application/json' }, { method: 'POST', body: JSON.stringify({ query, variables }) });
    const out = JSON.parse(res.text) as { data?: T; errors?: { message: string; type?: string }[] };
    if (out.errors?.length && !(opts.partial && out.data && out.errors.every((e) => e.type === 'NOT_FOUND'))) throw new GitHubError(`graphql: ${out.errors.map((e) => e.message).join('; ')}`, 200);
    if (!out.data) throw new GitHubError('graphql answered no data', 200);
    return out.data;
  }

  private async request(path: string, headers: Record<string, string>, init: { method?: string; body?: string; redirect?: 'manual' } = {}, retried = false): Promise<{ status: number; headers: Record<string, string>; text: string }> {
    this.token ??= await this.tokens();
    const method = init.method ?? 'GET';
    const res = await this.http(`${API}/${path}`, {
      method,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.redirect ? { redirect: init.redirect } : {}),
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'scout',
        ...headers,
      },
      timeoutMs: 60_000,
    });
    this.readRate(res.headers);
    if (res.status === 401 && !retried) {
      this.token = undefined;
      return this.request(path, headers, init, true);
    }
    if (res.status >= 400) throw new GitHubError(`${method} ${path}: http ${res.status} ${res.text.slice(0, 200)}`, res.status);
    return res;
  }

  private readRate(h: Record<string, string>): void {
    const pool = h['x-ratelimit-resource'];
    const remaining = Number(h['x-ratelimit-remaining']);
    const limit = Number(h['x-ratelimit-limit']);
    const reset = Number(h['x-ratelimit-reset']);
    if (pool && h['x-ratelimit-remaining'] !== undefined && Number.isFinite(remaining) && Number.isFinite(limit)) this.rates[pool] = { remaining, limit, resetAt: reset * 1000 };
  }
}
