import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureDaemon, requestUnix } from '../agy/daemon.ts';
import { Monitor, type PersistedState } from '../agy/monitor.ts';
import { codeFingerprint, socketPath } from '../agy/paths.ts';
import { GitHub, type Http } from '../src/github.ts';
import { fakeGitHub } from './fakegithub.ts';

const AGY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agy');

function createHarness(http: Http, initial?: PersistedState) {
  let now = Date.parse('2026-10-01T12:00:00Z');
  let seq = 0;
  let saved: PersistedState | undefined = initial;
  const gh = new GitHub(http, async () => 'tok');
  const monitor = new Monitor({
    now: () => now,
    gh,
    resolveRepo: async (cwd) => (cwd.startsWith('/repo/or') ? 'o/r' : cwd.startsWith('/repo/ab') ? 'a/b' : undefined),
    load: async () => saved,
    save: async (state) => {
      saved = structuredClone(state);
    },
    id: () => `w${++seq}`,
    waitCmd: (subId) => `node wait.ts ${subId}`,
  });
  return {
    monitor,
    advance: (ms: number) => {
      now += ms;
    },
    getSaved: () => saved,
    setRate: (pool: string, remaining: number, limit: number) => {
      gh.rates[pool] = { remaining, limit, resetAt: now + 30 * 60_000 };
    },
  };
}

function makeRichHttp(fake: ReturnType<typeof fakeGitHub>) {
  const http: Http = async (url, init) => {
    const p = url.replace('https://api.github.com/', '');
    if (p === 'repos/o/r/issues/1') {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          title: 'issue one',
          state: 'open',
          body: 'hello world',
          html_url: 'https://github.com/o/r/issues/1',
          user: { login: 'alice' },
          labels: [{ name: 'bug' }],
        }),
      };
    }
    if (p === 'repos/o/r/issues/1/comments?per_page=100') {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify([{ user: { login: 'bob' }, created_at: '2026-10-01T12:00:00Z', body: 'looks good' }]),
      };
    }
    if (p === 'repos/o/r/actions/runs/9/jobs?per_page=100') {
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          jobs: [
            {
              id: 501,
              run_id: 9,
              name: 'test',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/o/r/actions/runs/9/job/501',
              steps: [],
            },
          ],
        }),
      };
    }
    if (p === 'repos/o/r/actions/jobs/501/logs') {
      return {
        status: 200,
        headers: {},
        text: '2026-10-01T12:00:00Z ok line\n2026-10-01T12:00:01Z ##[error] test boom\n',
      };
    }
    return fake.http(url, init);
  };
  return http;
}

describe('agy Monitor', () => {
  it('serves view, watch, and log tools', async () => {
    const fake = fakeGitHub();
    fake.world.issues.push({ number: 1, title: 'issue one' });
    fake.world.pulls.push({
      number: 101,
      title: 'pr 101',
      checks: [{ name: 'build', status: 'in_progress', conclusion: null }],
    });
    const h = createHarness(makeRichHttp(fake));
    await h.monitor.init();
    h.setRate('core', 4990, 5000);
    await h.monitor.recordContext({ conversationId: 'c1', cwd: '/repo/or' });
    await h.monitor.tick();

    const repos = await h.monitor.callTool('view', { what: 'repos' });
    expect(repos).toContain('o/r');

    const rates = await h.monitor.callTool('view', { what: 'rates' });
    expect(rates).toContain('core: 4990/5000');

    const issues = await h.monitor.callTool('view', { what: 'issues' });
    expect(issues).toContain('#1 issue one');

    const prs = await h.monitor.callTool('view', { what: 'prs' });
    expect(prs).toContain('#101');

    const issue = await h.monitor.callTool('view', { what: 'issue', number: 1 });
    expect(issue).toContain('hello world');
    expect(issue).toContain('looks good');

    const pr = await h.monitor.callTool('view', { what: 'pr', number: 101 });
    expect(pr).toContain('test: failure (job 501)');

    const logText = await h.monitor.callTool('log', { job: 501 });
    expect(logText).toContain('##[error] test boom');

    const runLog = await h.monitor.callTool('log', { run: 9 });
    expect(runLog).toContain('test: failure (job 501)');
    expect(runLog).toContain('test boom');

    const sub = await h.monitor.callTool('watch', {
      action: 'subscribe',
      scope: 'pr 101',
      until: 'settled',
      sha: 'aaaaaaa',
    });
    expect(sub).toContain('subscribed w1');
    expect(sub).toContain('node wait.ts w1');

    const list = await h.monitor.callTool('watch', { action: 'list' });
    expect(list).toContain('w1');

    const unsub = await h.monitor.callTool('watch', { action: 'unsubscribe', id: 'w1' });
    expect(unsub).toBe('unsubscribed w1');
  });

  it('answers immediately when a pr watch head already settled or merged', async () => {
    const fake = fakeGitHub();
    fake.world.pulls.push({
      number: 101,
      title: 'settled pr',
      checks: [{ name: 'build', status: 'completed', conclusion: 'success' }],
    });
    fake.world.closedPulls.push({
      number: 102,
      title: 'merged pr',
      merged: true,
      updatedAt: Date.parse('2026-10-01T12:00:00Z'),
    });
    const h = createHarness(fake.http);
    await h.monitor.init();
    await h.monitor.recordContext({ conversationId: 'c1', cwd: '/repo/or' });
    await h.monitor.tick();

    const settled = await h.monitor.callTool('watch', {
      action: 'subscribe',
      scope: 'pr 101',
      until: 'settled',
      sha: 'aaaaaaa',
    });
    expect(settled).toContain('not subscribed');
    expect(settled).toContain('already settled success');

    const merged = await h.monitor.callTool('watch', {
      action: 'subscribe',
      scope: 'pr 102',
      until: 'merged',
    });
    expect(merged).toContain('not subscribed');
    expect(merged).toContain('pr #102 is merged');
  });

  it('delivers events to drainConversation when no waiter is attached', async () => {
    const fake = fakeGitHub();
    fake.world.pulls.push({
      number: 101,
      title: 'ci pr',
      checks: [{ name: 'build', status: 'in_progress', conclusion: null }],
    });
    const h = createHarness(fake.http);
    await h.monitor.init();
    await h.monitor.recordContext({ conversationId: 'c1', cwd: '/repo/or' });
    await h.monitor.tick();
    await h.monitor.callTool('watch', { action: 'subscribe', scope: 'pr 101', until: 'settled' });

    fake.world.pulls[0]!.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
    h.advance(25_000);
    await h.monitor.tick();

    expect(await h.monitor.drainConversation('c2')).toBeUndefined();
    const drained = await h.monitor.drainConversation('c1');
    expect(drained).toContain('[scout r]');
    expect(drained).toContain('ci settled success');
    expect(await h.monitor.drainConversation('c1')).toBeUndefined();
  });

  it('delivers directly to active waitFor without duplicating in drainConversation', async () => {
    const fake = fakeGitHub();
    fake.world.pulls.push({
      number: 101,
      title: 'ci pr',
      checks: [{ name: 'build', status: 'in_progress', conclusion: null }],
    });
    const h = createHarness(fake.http);
    await h.monitor.init();
    await h.monitor.recordContext({ conversationId: 'c1', cwd: '/repo/or' });
    await h.monitor.tick();
    await h.monitor.callTool('watch', { action: 'subscribe', scope: 'pr 101', until: 'settled' });

    const waiting = h.monitor.waitFor(['w1']);
    fake.world.pulls[0]!.checks = [{ name: 'build', status: 'completed', conclusion: 'failure' }];
    h.advance(25_000);
    await h.monitor.tick();

    const res = await waiting;
    expect(res.text).toContain('ci settled failure');
    expect(await h.monitor.drainConversation('c1')).toBeUndefined();
  });

  it('drains already-buffered inbox letters when waitFor attaches late', async () => {
    const fake = fakeGitHub();
    fake.world.pulls.push({
      number: 101,
      title: 'ci pr',
      checks: [{ name: 'build', status: 'in_progress', conclusion: null }],
    });
    const h = createHarness(fake.http);
    await h.monitor.init();
    await h.monitor.recordContext({ conversationId: 'c1', cwd: '/repo/or' });
    await h.monitor.tick();
    await h.monitor.callTool('watch', { action: 'subscribe', scope: 'pr 101', until: 'settled' });

    fake.world.pulls[0]!.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
    h.advance(25_000);
    await h.monitor.tick();

    const res = await h.monitor.waitFor(['w1']);
    expect(res.text).toContain('ci settled success');
    expect(await h.monitor.drainConversation('c1')).toBeUndefined();
  });

  it('wakes active waiter on unsubscribe and cleans up on abort', async () => {
    const fake = fakeGitHub();
    fake.world.pulls.push({
      number: 101,
      title: 'ci pr',
      checks: [{ name: 'build', status: 'in_progress', conclusion: null }],
    });
    const h = createHarness(fake.http);
    await h.monitor.init();
    await h.monitor.recordContext({ conversationId: 'c1', cwd: '/repo/or' });
    await h.monitor.tick();
    await h.monitor.callTool('watch', { action: 'subscribe', scope: 'pr 101', until: 'settled' });

    const ac = new AbortController();
    const abortedWait = h.monitor.waitFor(['w1'], ac.signal);
    ac.abort();
    await expect(abortedWait).rejects.toThrow('aborted');
    expect(h.monitor.activeWaiterCount()).toBe(0);

    const waiting = h.monitor.waitFor(['w1']);
    await h.monitor.callTool('watch', { action: 'unsubscribe', id: 'w1' });
    const res = await waiting;
    expect(res.ended).toBe(true);
    expect(res.text).toContain('unsubscribed');
  });

  it('persists and reloads state across Monitor instances and isolates conversations', async () => {
    const fake = fakeGitHub();
    fake.world.pulls.push({
      number: 101,
      title: 'ci pr',
      checks: [{ name: 'build', status: 'in_progress', conclusion: null }],
    });
    const h1 = createHarness(fake.http);
    await h1.monitor.init();
    await h1.monitor.recordContext({ conversationId: 'c1', cwd: '/repo/or' });
    await h1.monitor.tick();
    await h1.monitor.callTool('watch', { action: 'subscribe', scope: 'pr 101', until: 'settled' });

    const h2 = createHarness(fake.http, h1.getSaved());
    await h2.monitor.init();
    expect(await h2.monitor.callTool('watch', { action: 'list' })).toContain('w1');
    await h2.monitor.recordContext({ conversationId: 'c2', cwd: '/repo/ab' });
    expect(await h2.monitor.callTool('view', { what: 'events' })).toBe('no events yet');

    fake.world.pulls[0]!.checks = [{ name: 'build', status: 'completed', conclusion: 'success' }];
    h2.advance(25_000);
    await h2.monitor.tick();
    expect(await h2.monitor.drainConversation('c2')).toBeUndefined();
    expect(await h2.monitor.drainConversation('c1')).toContain('ci settled success');
  });
});

describe('agy daemon, hook, and mcp IPC', () => {
  let tmpDir: string | undefined;
  let savedEnv: string | undefined;

  afterEach(async () => {
    if (tmpDir) {
      await requestUnix('POST', '/shutdown', undefined, 1_000, path.join(tmpDir, 'scout.sock')).catch(() => {});
      await new Promise((r) => setTimeout(r, 80));
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
    if (savedEnv === undefined) delete process.env.SCOUT_STATE_DIR;
    else process.env.SCOUT_STATE_DIR = savedEnv;
  });

  it('starts daemon, runs hook events, and serves MCP over stdio', async () => {
    savedEnv = process.env.SCOUT_STATE_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
    process.env.SCOUT_STATE_DIR = tmpDir;

    await ensureDaemon();
    const health = await requestUnix<{ ok: boolean; fingerprint: string }>('GET', '/health', undefined, 1_000, socketPath());
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);
    expect(health.data.fingerprint).toBe(codeFingerprint());

    const runHook = async (payload: Record<string, unknown>) => {
      const child = spawn(process.execPath, [path.join(AGY_DIR, 'hook.ts')], {
        env: { ...process.env, SCOUT_STATE_DIR: tmpDir },
      });
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
      child.stdin.end(JSON.stringify(payload));
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      expect(code).toBe(0);
      return JSON.parse(out) as Record<string, unknown>;
    };

    expect(
      await runHook({ hookEventName: 'SessionStart', conversationId: 'conv-1', cwd: '/nonexistent' }),
    ).toEqual({});
    expect(
      await runHook({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        cwd: '/nonexistent',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'scout_github' } },
      }),
    ).toEqual({});
    expect(
      await runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-1', cwd: '/nonexistent' }),
    ).toEqual({});

    const mcp = spawn(process.execPath, [path.join(AGY_DIR, 'mcp.ts')], {
      env: { ...process.env, SCOUT_STATE_DIR: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = readline.createInterface({ input: mcp.stdout });
    const responses: Record<string, unknown>[] = [];
    const waitForId = (id: number) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const existing = responses.find((r) => r.id === id);
        if (existing) return resolve(existing);
        const onLine = (line: string) => {
          const msg = JSON.parse(line) as Record<string, unknown>;
          responses.push(msg);
          if (msg.id === id) {
            rl.off('line', onLine);
            resolve(msg);
          }
        };
        rl.on('line', onLine);
      });

    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const init = await waitForId(1);
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('scout-github');

    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    const list = await waitForId(2);
    const toolNames = (list.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(toolNames).toEqual(['view', 'watch', 'log']);

    mcp.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'view', arguments: { what: 'repos' } } })}\n`,
    );
    const call = await waitForId(3);
    expect((call.result as { isError?: boolean }).isError).not.toBe(true);
    expect((call.result as { content: { text: string }[] }).content[0]?.text).toContain('no repositories monitored yet');

    mcp.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'watch', arguments: { action: 'list' } } })}\n`,
    );
    const watchList = await waitForId(4);
    expect((watchList.result as { content: { text: string }[] }).content[0]?.text).toBe('no subscriptions');

    mcp.stdin.end();
    await new Promise<void>((resolve) => mcp.on('close', () => resolve()));
    rl.close();
  });
});
