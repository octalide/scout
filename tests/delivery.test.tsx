import { expect, mock, test, type TestBody } from 'claude-code/testing';
import { fakeGitHub } from './fakegithub.ts';

const T0 = Date.parse('2026-10-01T12:00:00Z');
type On = Parameters<TestBody>[1];

// the engine beneath the mod: a checkout of o/r on main, agents as the test lists them, a fake github, a small model
// that answers what `reply` holds, and a record of what the mod sends, submits and asks the model
function engine(on: On, agents: { id: string; status: string; description?: string; label?: string }[], reply = 'none', gate: Promise<void> = Promise.resolve()) {
  const gh = fakeGitHub();
  const out = { sent: [] as { to: unknown; text: string }[], submitted: [] as string[], asked: [] as { model: string; prompt: string }[], reply };
  // the transcript every loop reads as, newest last; a read after a row returns the rows past it
  const transcript = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't', tool: 'Bash', input: { command: 'npm version 8.0.2' } }], uuid: 'm1' }];
  on('model.complete', async (_, e) => {
    await gate;
    out.asked.push({ model: e.model ?? '', prompt: typeof e.prompt === 'string' ? e.prompt : '' });
    return { value: { isAnswered: true, text: out.reply, usage: { input_tokens: 400, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } };
  });
  on('session.messages', (_, e) => {
    const a = e as { after?: string; last?: number };
    const from = a.after !== undefined ? transcript.findIndex((m) => m.uuid === a.after) + 1 : Math.max(0, transcript.length - (a.last ?? transcript.length));
    return { value: transcript.slice(from) as never };
  });
  on('command.register', () => ({ value: { command: 'scout' } }));
  on('tool.register', (_, e) => ({ value: { tool: `mcp__scout__${e.name}` } }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('ui.status', () => ({ value: undefined }));
  on('ui.log', () => ({ value: undefined }));
  on('session.cwd', () => ({ value: '/w' }));
  on('agent.list', () => ({ value: agents.map((a) => ({ ...a, description: a.description ?? `agent ${a.id}`, type: 'general-purpose', kind: 'local_agent', taskStatus: 'running', label: a.label ?? a.description ?? `agent ${a.id}`, startTime: 0, cwd: `/w/${a.id}` })) as never }));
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
  return { world: gh.world, out, transcript };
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
  expect(out.sent[0]?.text).toMatch(/^\[scout r\]\nci settled failure: pr #101/);
  expect(out.submitted).toEqual([]);
  const list = await $.tool.call({ tool: 'mcp__scout__watch', action: 'list' });
  expect(JSON.stringify(list)).toMatch(/no subscriptions/);
});

test('a watch goes with its agent once the agent is stopped or gone, and a completed agent keeps only what it waits on', async ($, on) => {
  const clock = mock.clock(on, { now: T0 });
  const agents = [{ id: 'A', status: 'running' }, { id: 'B', status: 'running' }, { id: 'C', status: 'running' }];
  const { world, out } = engine(on, agents);
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  for (const id of ['A', 'B', 'C']) await $.tool.call(watch(id));
  await $.tool.call({ tool: 'mcp__scout__watch', action: 'subscribe', scope: 'release', repo: 'o/r', agentId: 'B' });
  agents[0]!.status = 'killed';
  agents[1]!.status = 'completed';
  agents.splice(2, 1);
  await clock.advance(10_000);
  const list = JSON.stringify(await $.tool.call({ tool: 'mcp__scout__watch', action: 'list' }));
  expect(list).toMatch(/pr #101 .*to agent B/);
  expect(list).not.toMatch(/releases/);
  expect(list).not.toMatch(/to agent [AC]/);
  settle(world, 'FAILURE');
  await clock.advance(30_000);
  expect(out.sent.map((m) => m.to)).toEqual(['B']);
  expect(out.submitted).toEqual([]);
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

test('a verdict that rode a main-loop turn the person interrupted rides the next turn again', async ($, on) => {
  const clock = mock.clock(on, { now: T0 });
  const { world, out } = engine(on, []);
  on('turn.start', (_, e) => ({ turnId: e.turnId }));
  on('turn.complete', () => ({ text: '' }));
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.tool.call(watch());
  await $.turn.start({ text: '', turnId: 't1' });
  settle(world, 'SUCCESS');
  await clock.advance(30_000);
  const first = await $.tool.call({ tool: 'mcp__scout__view', what: 'rates' });
  expect(JSON.stringify(first)).toMatch(/ci settled success: pr #101/);
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' });
  await clock.advance(20_000);
  expect(out.submitted).toEqual([]);
  await $.turn.start({ text: '', turnId: 't2' });
  const again = await $.tool.call({ tool: 'mcp__scout__view', what: 'rates' });
  expect(JSON.stringify(again)).toMatch(/ci settled success: pr #101/);
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' });
  await clock.advance(30_000);
  expect(out.submitted).toEqual([]);
});

test('what rode an interrupted turn goes as a prompt once the grace passes with no turn', async ($, on) => {
  const clock = mock.clock(on, { now: T0 });
  const { world, out } = engine(on, []);
  on('turn.start', (_, e) => ({ turnId: e.turnId }));
  on('turn.complete', () => ({ text: '' }));
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.tool.call(watch());
  await $.turn.start({ text: '', turnId: 't1' });
  settle(world, 'SUCCESS');
  await clock.advance(30_000);
  await $.tool.call({ tool: 'mcp__scout__view', what: 'rates' });
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' });
  await clock.advance(20_000);
  expect(out.submitted).toEqual([]);
  await clock.advance(60_000);
  expect(out.submitted.length).toBe(1);
  expect(out.submitted[0]).toMatch(/ci settled success: pr #101/);
});

test('an event two watches of one loop take is told once', async ($, on) => {
  const clock = mock.clock(on, { now: T0 });
  const agents = [{ id: 'A', status: 'running' }];
  const { world, out } = engine(on, agents);
  world.pulls = [{ number: 101, title: 'fix', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }];
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.tool.call(watch('A'));
  await $.tool.call({ tool: 'mcp__scout__watch', action: 'subscribe', scope: 'repo', ci: 'settled', until: 'settled', repo: 'o/r', agentId: 'A' });
  agents[0]!.status = 'completed';
  settle(world, 'FAILURE');
  await clock.advance(30_000);
  expect(out.sent.length).toBe(1);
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

test('an agent named for an issue draws its row from it, its label not repeating the reference, and one named for a pr keeps the engine row', async ($, on) => {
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
  expect(drawn.get('A')?.label).toBe('parser · reading files');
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

test('an agent no source places is labelled with the entry a small model infers, marked as inferred', async ($, on) => {
  const agents = [{ id: 'A', status: 'running', description: 'cut it', label: 'Bumping versions for the release' }];
  const { out } = engine(on, agents, 'on q1');
  const drawn = rows(on);
  const clock = mock.clock(on, { now: T0 });
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.tool.call({ tool: 'mcp__scout__queue', action: 'add', items: ['8.0.2 release'] });
  agents[0]!.label = 'Tagging v8.0.2';
  await clock.advance(10_000);
  expect(out.asked.at(-1)?.model).toBe('haiku');
  expect(out.asked.at(-1)?.prompt).toContain('q1 waiting step 8.0.2 release');
  expect(out.asked[0]?.prompt).toContain('tool: Bash npm version 8.0.2');
  await $.ui.render(row('A'));
  expect(drawn.get('A')?.label).toBe('~8.0.2 release · reading files');
  expect(plain(drawn.get('A')?.body)).toMatch(/^~8\.0\.2 release +running/);
  const queue = await $.tool.call({ tool: 'mcp__scout__view', what: 'queue' });
  expect(JSON.stringify(queue)).toMatch(/next:.*q1 8\.0\.2 release.*queued · on it: ~cut it/);
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__scout__view', what: 'rates' }))).toMatch(/inference, subagents: \d+ calls?, \d+ in, \d+ out/);
  const asked = out.asked.length;
  await clock.advance(30_000);
  expect(out.asked.length).toBe(asked);
  await $.tool.call({ tool: 'mcp__scout__queue', action: 'start', items: ['q1'], agentId: 'A' });
  await clock.advance(10_000);
  await $.ui.render(row('A'));
  expect(drawn.get('A')?.label).toBe('8.0.2 release · reading files');
  expect(out.asked.length).toBe(asked);
});

test('a tick during a call asks nothing more, and an agent with no summary yet is not asked', async ($, on) => {
  const agents = [{ id: 'A', status: 'running', label: 'Reading' }, { id: 'B', status: 'running' }];
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  const { out } = engine(on, agents, 'none', held);
  const clock = mock.clock(on, { now: T0 });
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await clock.advance(20_000);
  release();
  await clock.advance(10_000);
  expect(out.asked.length).toBe(1);
  expect(out.asked[0]?.prompt).toContain('<progress>Reading</progress>');
});

test('a turn end asks again when the loop did something since, and not when it did nothing', async ($, on) => {
  const { out, transcript } = engine(on, [{ id: 'A', status: 'running', label: 'Reading' }], 'on text bisecting a flaky test');
  const drawn = rows(on);
  on('turn.complete', () => ({ text: '' }));
  const clock = mock.clock(on, { now: T0 });
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await clock.advance(10_000);
  const asked = out.asked.length;
  expect(asked).toBe(1);
  await $.turn.complete({ agentId: 'A', answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' });
  await clock.advance(1_000);
  expect(out.asked.length).toBe(asked);
  transcript.push({ role: 'assistant', text: 'bisecting', toolUses: [], uuid: 'm2' });
  await $.turn.complete({ agentId: 'A', answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' });
  await clock.advance(1_000);
  expect(out.asked.length).toBe(asked + 1);
  expect(out.asked.at(-1)?.prompt).toContain('assistant: bisecting');
  expect(out.asked.at(-1)?.prompt).not.toContain('npm version');
  await $.ui.render(row('A'));
  expect(drawn.get('A')?.label).toBe('~bisecting a flaky test · reading files');
});

test('both options turned off ask nothing', { options: { infer: false, track: false } }, async ($, on) => {
  const { out } = engine(on, [{ id: 'A', status: 'running', label: 'Reading' }], 'on text bisecting');
  const drawn = rows(on);
  on('turn.complete', () => ({ text: '' }));
  const clock = mock.clock(on, { now: T0 });
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await clock.advance(10_000);
  await $.turn.complete({ agentId: 'A', answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' });
  await clock.advance(1_000);
  expect(out.asked).toEqual([]);
  await $.ui.render(row('A'));
  expect(drawn.get('A')).toEqual({ label: 'reading files' });
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__scout__view', what: 'rates' }))).toContain('inference: off');
});

test("the main loop's turn end keeps the queue current, marked, and an undo is not made again", async ($, on) => {
  const { out, transcript } = engine(on, [], 'start q1\nadd write the notes');
  on('turn.complete', () => ({ text: '' }));
  const clock = mock.clock(on, { now: T0 });
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.tool.call({ tool: 'mcp__scout__queue', action: 'add', items: ['bump the pin'] });
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' });
  await clock.advance(1_000);
  expect(out.asked.at(-1)?.prompt).toMatch(/^<loop>main<\/loop>\n<transcript>\ntool: Bash npm version 8\.0\.2/);
  const queue = JSON.stringify(await $.tool.call({ tool: 'mcp__scout__view', what: 'queue' }));
  expect(queue).toMatch(/q1 bump the pin\\n  active since [\d:]+ · ~ inferred/);
  expect(queue).toMatch(/q2 write the notes\\n  active since [\d:]+ · ~ inferred/);
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__scout__view', what: 'rates' }))).toMatch(/inference, main loop: 1 call, 400 in, 5 out/);
  const ui = await $.ui.mount({ plugin: 'scout', component: 'Pane', requestId: 'scout', surface: 'terminal', props: { title: 'scout', isFocused: false, bodyColumns: 120, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} } });
  expect((await ui.find({ type: 'Text', text: /^haiku/ }))?.text).toMatch(/^haiku {2}○ idle {2}1 call · 405 tokens {2}~ main: started q1 bump the pin, added q2 write the notes · 1s ago$/);
  await ui.unmount();
  await $.tool.call({ tool: 'mcp__scout__queue', action: 'undo', items: ['q1'] });
  transcript.push({ role: 'assistant', text: 'still on the pin', toolUses: [], uuid: 'm2' });
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' });
  await clock.advance(1_000);
  expect(out.asked.length).toBe(2);
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__scout__view', what: 'queue' }))).toMatch(/next:.*q1 bump the pin\\n  queued/);
});

test('with labels off, the tracker still follows the loops', { options: { infer: false } }, async ($, on) => {
  const { out } = engine(on, [], 'add write the notes');
  on('turn.complete', () => ({ text: '' }));
  const clock = mock.clock(on, { now: T0 });
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true });
  await clock.settle();
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' });
  await clock.advance(1_000);
  expect(out.asked.length).toBe(1);
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__scout__view', what: 'queue' }))).toContain('q1 write the notes');
});
