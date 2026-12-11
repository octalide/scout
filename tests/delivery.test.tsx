import { expect, mock, test, type TestBody } from 'claude-code/testing';
import { fakeGitHub } from './fakegithub.ts';

const T0 = Date.parse('2026-10-01T12:00:00Z');
type On = Parameters<TestBody>[1];

// the engine beneath the mod: a checkout of o/r on main, agents as the test lists them, a fake github, and a record of
// what the mod sends and submits
function engine(on: On, agents: { id: string; status: string; description?: string }[]) {
  const gh = fakeGitHub();
  const out = { sent: [] as { to: unknown; text: string }[], submitted: [] as string[] };
  on('command.register', () => ({ value: { command: 'scout' } }));
  on('tool.register', (_, e) => ({ value: { tool: `mcp__scout__${e.name}` } }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('ui.status', () => ({ value: undefined }));
  on('ui.log', () => ({ value: undefined }));
  on('session.cwd', () => ({ value: '/w' }));
  on('agent.list', () => ({ value: agents.map((a) => ({ ...a, description: a.description ?? `agent ${a.id}`, type: 'general-purpose', kind: 'local_agent', taskStatus: 'running', label: '', startTime: 0, cwd: `/w/${a.id}` })) as never }));
  on('process.run', (_, e) => {
    const argv = e.argv.join(' ');
    const stdout = argv === 'gh auth token' ? 't' : argv.endsWith('remote.origin.url') ? 'git@github.com:o/r.git' : argv.endsWith('--abbrev-ref HEAD') ? 'main' : '';
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
  });
  on('http.fetch', async (_, e) => {
    const res = await gh.http(e.url, { method: e.init?.method ?? 'GET', headers: (e.init?.headers ?? {}) as Record<string, string>, ...(typeof e.init?.body === 'string' ? { body: e.init.body } : {}), timeoutMs: 1000 });
    return { value: { ...res, ok: res.status < 300 } };
  });
  on('session.send', (_, e) => {
    out.sent.push({ to: e.to, text: e.text });
    return { isDelivered: true };
  });
  on('prompt.submit', (_, e) => {
    out.submitted.push(e.text);
    return { text: e.text };
  });
  return { world: gh.world, out };
}

const watch = (agentId?: string) => ({ tool: 'mcp__scout__watch', action: 'subscribe', scope: 'pr 101', until: 'settled', repo: 'o/r', ...(agentId ? { agentId } : {}) }) as const;
const settle = (world: ReturnType<typeof engine>['world'], conclusion: string) => {
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'COMPLETED', conclusion }] }];
};

test('a settled verdict reaches the agent that waited on it, which has ended its turn', async ($, on) => {
  const clock = mock.clock(on, { now: T0 });
  const agents = [{ id: 'A', status: 'running' }];
  const { world, out } = engine(on, agents);
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  const r = await $.tool.call(watch('A'));
  expect(JSON.stringify(r)).toMatch(/subscribed w/);
  settle(world, 'FAILURE');
  agents[0]!.status = 'completed';
  await clock.advance(30_000);
  expect(out.sent.length).toBe(1);
  expect(out.sent[0]?.to).toBe('A');
  expect(out.sent[0]?.text).toMatch(/^\[scout o\/r\]\nci settled failure: pr #101/);
  expect(out.submitted).toEqual([]);
  const list = await $.tool.call({ tool: 'mcp__scout__watch', action: 'list' });
  expect(JSON.stringify(list)).toMatch(/no subscriptions/);
});

test('a settled verdict for the idle main loop starts a turn', async ($, on) => {
  const clock = mock.clock(on, { now: T0 });
  const { world, out } = engine(on, []);
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.tool.call(watch());
  settle(world, 'SUCCESS');
  await clock.advance(30_000);
  expect(out.sent).toEqual([]);
  expect(out.submitted.length).toBe(1);
  expect(out.submitted[0]).toMatch(/ci settled success: pr #101/);
});

test('a verdict for an agent still running rides its next tool call, and no message follows', async ($, on) => {
  const clock = mock.clock(on, { now: T0 });
  const { world, out } = engine(on, [{ id: 'A', status: 'running' }]);
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.tool.call(watch('A'));
  settle(world, 'FAILURE');
  await clock.advance(25_000);
  expect(out.sent).toEqual([]);
  const r = await $.tool.call({ tool: 'mcp__scout__view', what: 'rates', agentId: 'A' });
  expect(JSON.stringify(r)).toMatch(/ci settled failure: pr #101/);
  await clock.advance(120_000);
  expect(out.sent).toEqual([]);
});

const row = (id: string, over: Record<string, unknown> = {}) => ({ component: 'AgentRow', props: { id, description: '', status: 'running', type: 'general-purpose', kind: 'local_agent', taskStatus: 'running', label: 'reading files', startTime: T0 - 12 * 60_000, tokenCount: 48_200, tokenSamples: [], cwd: '/w/a', rowIds: ['A', 'B'], isHidden: false, columns: 80, ...over } }) as never;
const plain = (s: string | undefined) => s?.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '').replace(/\x1b\[[\d;]*m/g, '');

function rows(on: On) {
  const drawn = new Map<string, { label: string; body?: string }>();
  on('ui.render', (_, e) => {
    const p = e.props as { id: string; label: string; body?: string };
    drawn.set(p.id, { label: p.label, ...(p.body !== undefined ? { body: p.body } : {}) });
    return { type: 'engine', ref: 0 } as never;
  });
  return drawn;
}

test('an agent named for an issue draws its row from it, and one named for a pr keeps the engine row', async ($, on) => {
  const { world } = engine(on, [{ id: 'A', status: 'running', description: 'fix o/r#7' }, { id: 'B', status: 'running', description: 'ci on #101' }]);
  const drawn = rows(on);
  const clock = mock.clock(on, { now: T0 });
  world.issues = [{ number: 7, title: 'parser' }];
  world.pulls = [{ number: 101, title: 'fix', checks: [] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await clock.advance(30_000);
  await $.ui.render(row('A'));
  await $.ui.render(row('B'));
  expect(drawn.get('A')?.label).toBe('o/r#7 parser · reading files');
  expect(plain(drawn.get('A')?.body)).toMatch(/^r#7 parser +running  13m   48k$/);
  expect(drawn.get('A')?.body).toContain('\x1b]8;;https://github.com/o/r/issues/7\x1b\\');
  expect(drawn.get('B')).toEqual({ label: 'reading files' });
  await $.ui.render(row('A', { body: 'mine' }));
  expect(drawn.get('A')?.body).toBe('mine');
});

test('a start gives an agent its row, over what it was named for', async ($, on) => {
  const { world } = engine(on, [{ id: 'A', status: 'running', description: 'fix o/r#7' }]);
  const drawn = rows(on);
  const clock = mock.clock(on, { now: T0 });
  world.issues = [{ number: 7, title: 'parser' }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  const added = await $.tool.call({ tool: 'mcp__scout__queue', action: 'add', items: ['8.0.2 release'] });
  const id = /added (q\d+)/.exec(JSON.stringify(added))?.[1] ?? '';
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__scout__queue', action: 'start', items: [id], agentId: 'A' }))).toContain('for agent A');
  await clock.advance(10_000);
  await $.ui.render(row('A'));
  expect(drawn.get('A')?.label).toBe('8.0.2 release · reading files');
  expect(plain(drawn.get('A')?.body)).toMatch(/^8\.0\.2 release +running  12m   48k$/);
});
