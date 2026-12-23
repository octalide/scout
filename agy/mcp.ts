import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ensureDaemon, requestUnix } from './daemon.ts';

const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readVersion(): string {
  try {
    const pkg = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8');
    return (JSON.parse(pkg) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const repoProp = {
  type: 'string',
  description: "owner/name, or a repository name scout knows; defaults to the session's checkout",
};

const TOOLS = [
  {
    name: 'view',
    description:
      'Read GitHub state through scout, which answers from conditional polls and costs no API quota when nothing moved. Prefer it to gh for reading: issue <number> (body and latest comments), pr <number> (checks and live jobs), issues and prs (open, in one repository), runs (recent workflow runs), events (latest events scout saw), rates (GitHub API quota), repos (monitored repositories and poll status).',
    inputSchema: {
      type: 'object',
      properties: {
        what: {
          type: 'string',
          enum: ['issue', 'pr', 'issues', 'prs', 'runs', 'events', 'rates', 'repos'],
        },
        number: { type: 'number', description: 'issue or pr number' },
        repo: repoProp,
        fresh: { type: 'boolean', description: 'force a fresh conditional poll before answering' },
      },
      required: ['what'],
    },
  },
  {
    name: 'watch',
    description:
      'Subscribe to repository events instead of polling gh. scope is repo, issue <n>, pr <n>, branch <name>, run <id>, tag <glob> or release. ci is settled (every verdict), failures (default), all or none. until settled, merged, closed or an ISO time removes it once reached. subscribe returns a watch id and a wait command to run in the background with WaitMsBeforeAsync=500 so Antigravity wakes you automatically when the event lands. Events for active watches without a waiter ride your next PreInvocation hook.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'list'] },
        scope: {
          type: 'string',
          description: 'repo (default), issue <n>, pr <n>, branch <name>, run <id>, tag <glob>, release',
        },
        repo: repoProp,
        ci: { type: 'string', enum: ['settled', 'failures', 'all', 'none'] },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description:
            'item events to take: opened, closed, reopened, merged, ready, draft, comment, review, pushed, edited, labeled, published, prerelease',
        },
        bots: {
          type: 'boolean',
          description: 'take events from bot accounts too; a release is taken either way',
        },
        until: { type: 'string', description: 'settled, merged, closed or an ISO time' },
        sha: {
          type: 'string',
          description: 'pr scope: the head you pushed, so a verdict on another head is not taken for yours',
        },
        id: { type: 'string', description: 'unsubscribe: the subscription id' },
      },
      required: ['action'],
    },
  },
  {
    name: 'log',
    description:
      "A CI job's log, in place of gh run view --log, trimmed to its errors and what led up to them by default, or to a grep or a tail. Give job (an id from view pr or view runs), or run to read every failed job of that run.",
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'number' },
        run: { type: 'number' },
        repo: repoProp,
        grep: { type: 'string', description: 'a regular expression, case ignored' },
        tail: { type: 'number', description: 'last lines to keep' },
      },
    },
  },
];

function log(msg: string): void {
  process.stderr.write(`[scout-mcp] ${msg}\n`);
}

function writeResponse(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function handleRequest(msg: Record<string, unknown>): Promise<void> {
  const id = msg.id;
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params =
    msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? (msg.params as Record<string, unknown>)
      : {};

  if (method === 'initialize') {
    void ensureDaemon().catch((err: unknown) => {
      log(`daemon start failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    writeResponse({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'scout-github', version: readVersion() },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }
  if (method === 'ping') {
    writeResponse({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    writeResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    try {
      await ensureDaemon();
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const res = await requestUnix<{ text?: string; error?: string }>(
        'POST',
        '/tool',
        { name, arguments: args },
        90_000,
      );
      if (res.status !== 200) {
        throw new Error(res.data?.error ?? `daemon answered http ${res.status}`);
      }
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: res.data?.text ?? '' }] },
      });
    } catch (err) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        },
      });
    }
    return;
  }
  if (id !== undefined) {
    writeResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    msg = parsed as Record<string, unknown>;
  } catch (err) {
    log(`invalid MCP JSON: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  handleRequest(msg).catch((err: unknown) => {
    log(`request error: ${err instanceof Error ? err.message : String(err)}`);
  });
});
rl.on('close', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
