import { expect, mock, test, type TestBody } from 'claude-code/testing';

const PANE = {
  plugin: 'scout',
  component: 'Pane',
  requestId: 'scout',
  props: { title: 'scout', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const;

// the engine beneath the mod, answering what its start asks for; no process or network runs here, so its polls fail
function engine(on: Parameters<TestBody>[1], placed = new Map<string, unknown>()) {
  mock.clock(on, { now: Date.parse('2026-10-01T12:00:00Z') });
  on('ui.status', () => ({ value: undefined }));
  on('ui.log', () => ({ value: undefined }));
  on('command.register', () => ({ value: { command: 'scout' } }));
  on('tool.register', (_, e) => {
    placed.set(e.name, e.isDeferred);
    return { value: { tool: `mcp__scout__${e.name}` } };
  });
  on('ui.open', () => ({ value: { isPlaced: true } }));
  on('session.start', (_, e) => ({ cwd: e.cwd }));
}

test('the pane draws its work and events on every surface', async ($, on) => {
  engine(on);
  let tab: { value: unknown; version: number } = { value: undefined, version: 0 };
  on('state.set', { key: 'tab' }, (_, e) => {
    tab = { value: e.value, version: tab.version + 1 };
    return { value: { isSet: true, version: tab.version } };
  });
  on('state.get', (_, e) => {
    if (e.key === 'tab') return { value: tab };
    if (e.key === 'queue') return { value: { value: { shape: 'queue-1', value: [{ id: 'q1', issue: { repo: 'o/r', number: 7 }, source: 'queue', note: 'design first', addedAt: 0, startedAt: 0 }] }, version: 1 } };
    if (e.key === 'feed') return { value: { value: { shape: 'feed-1', value: [{ id: 'x', kind: 'release', repo: 'o/r', at: 0, tags: ['published'], text: 'release v1.0.0 published by alice' }] }, version: 1 } };
    return { value: { value: undefined, version: 0 } };
  });
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true });
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface });
    expect((await ui.find({ key: 'tab:events' }))?.text).toMatch(/events 1/);
    expect((await ui.find({ type: 'Button', text: /^NOW/ }))?.text).toMatch(/1 under way/);
    expect((await ui.find({ type: 'Button', text: /r#7/ }))?.text).toMatch(/^○  r#7 +· design first$/);
    expect((await ui.find({ type: 'Text', text: /release v1/ }))?.text).toMatch(/r release v1.0.0 published by alice/);
    await ui.press({ key: 'tab:events' });
    await ui.unmount();
    // the mock store raises no change, so the tab is read on the next drawing
    const events = await $.ui.mount({ ...PANE, surface });
    expect(await events.find({ type: 'Button', text: /^NOW/ })).toBeUndefined();
    expect((await events.find({ type: 'Text', text: /release v1/ }))?.text).toMatch(/r release v1.0.0 published by alice/);
    await events.press({ key: 'tab:all' });
    await events.unmount();
  }
});

test('every pane row is one line within the pane, a linked row too', async ($, on) => {
  engine(on);
  const title = 'a title long enough to run far past any narrow pane it could be drawn in';
  on('state.get', (_, e) => {
    if (e.key === 'queue') return { value: { value: { shape: 'queue-1', value: [{ id: 'q1', issue: { repo: 'o/r', number: 7 }, title, source: 'queue', addedAt: 0, startedAt: 0 }] }, version: 1 } };
    return { value: { value: undefined, version: 0 } };
  });
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true });
  for (const cols of [20, 40]) {
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: cols } });
    const rows = await ui.findAll({ type: 'Button', text: /r#7/ });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.text.length).toBeLessThanOrEqual(cols);
      expect((row.children[0] as { type: string; props: { wrap?: string } }).props.wrap).toBe('truncate-end');
    }
    await ui.unmount();
  }
});

test('the tools an agent reaches for first are in its own tool list, not behind ToolSearch', async ($, on) => {
  const placed = new Map<string, unknown>();
  engine(on, placed);
  on('state.get', () => ({ value: { value: undefined, version: 0 } }));
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true });
  expect([...placed]).toEqual([['queue', false], ['watch', false], ['view', false], ['log', true]]);
});
