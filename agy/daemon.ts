import { execFile } from 'node:child_process';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GitHub, type Http } from '../src/github.ts';
import { repoOfRemote } from '../src/repo.ts';
import type { RepoName } from '../src/types.ts';
import { Monitor, type PersistedState } from './monitor.ts';
import { codeFingerprint, daemonScriptPath, socketPath, stateDir, statePath, waitScriptPath } from './paths.ts';

const execFileAsync = promisify(execFile);

const TICK_MS = 5_000;
const IDLE_CHECK_MS = 60_000;
const IDLE_SHUTDOWN_MS = 15 * 60_000;

export type UnixResponse<T = unknown> = { status: number; data: T };

export function requestUnix<T = unknown>(
  method: 'GET' | 'POST',
  urlPath: string,
  body?: unknown,
  timeoutMs = 5_000,
  sock = socketPath(),
): Promise<UnixResponse<T>> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: sock,
        path: urlPath,
        method,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = text;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch {
              data = text;
            }
          } else {
            data = {};
          }
          resolve({ status: res.statusCode ?? 0, data: data as T });
        });
      },
    );
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`scout daemon request timed out after ${timeoutMs}ms`));
      });
    }
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

type HealthBody = { ok?: boolean; pid?: number; fingerprint?: string };

export async function daemonHealthy(timeoutMs = 400, sock = socketPath()): Promise<HealthBody | undefined> {
  try {
    const res = await requestUnix<HealthBody>('GET', '/health', undefined, timeoutMs, sock);
    return res.status === 200 && res.data?.ok ? res.data : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureDaemon(): Promise<void> {
  const sock = socketPath();
  const want = codeFingerprint();
  const health = await daemonHealthy(400, sock);
  if (health && health.fingerprint === want) return;

  if (health) {
    await requestUnix('POST', '/shutdown', undefined, 1_000, sock).catch(() => {});
    for (let i = 0; i < 40; i++) {
      if (!(await daemonHealthy(200, sock))) break;
      await sleep(50);
    }
  }

  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [daemonScriptPath()], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

  for (let i = 0; i < 100; i++) {
    const ready = await daemonHealthy(300, sock);
    if (ready && ready.fingerprint === want) return;
    await sleep(50);
  }
  throw new Error('scout daemon failed to start');
}

function createHttp(): Http {
  return async (url, init) => {
    const res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: init.redirect ?? 'follow',
      signal: AbortSignal.timeout(init.timeoutMs),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { status: res.status, headers, text: await res.text() };
  };
}

async function readGhToken(): Promise<string> {
  const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 15_000 });
  const token = stdout.trim();
  if (!token) throw new Error('gh auth token printed nothing: run gh auth login');
  return token;
}

async function resolveGitRepo(cwd: string): Promise<RepoName | undefined> {
  if (!cwd) return undefined;
  try {
    const { stdout } = await execFileAsync('git', ['config', '--get', 'remote.origin.url'], {
      cwd,
      timeout: 5_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    return repoOfRemote(stdout);
  } catch {
    return undefined;
  }
}

function log(line: string): void {
  process.stderr.write(`[scout-daemon] ${line}\n`);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          reject(new Error('expected JSON object body'));
        }
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function loadState(): Promise<PersistedState | undefined> {
  try {
    const raw = await fs.promises.readFile(statePath(), 'utf8');
    return JSON.parse(raw) as PersistedState;
  } catch {
    return undefined;
  }
}

function createSaver(): (state: PersistedState) => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  let seq = 0;
  return (state) => {
    const next = chain.then(async () => {
      const dir = stateDir();
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      const target = statePath();
      const tmp = `${target}.tmp.${process.pid}.${++seq}`;
      await fs.promises.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
      await fs.promises.rename(tmp, target);
    });
    chain = next.catch((err: unknown) => {
      log(`save failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return next;
  };
}

async function listenSocket(server: http.Server, sock: string): Promise<boolean> {
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    if (await daemonHealthy(400, sock)) return false;
    try {
      fs.unlinkSync(sock);
    } catch {
      // ignore race
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return true;
  }
}

async function startDaemon(): Promise<void> {
  const dir = stateDir();
  const sock = socketPath();
  const fingerprint = codeFingerprint();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });

  const gh = new GitHub(createHttp(), readGhToken);
  const save = createSaver();
  const waitScript = waitScriptPath();
  const monitor = new Monitor({
    now: () => Date.now(),
    gh,
    resolveRepo: resolveGitRepo,
    load: loadState,
    save,
    id: () => `w${randomUUID().slice(0, 6)}`,
    waitCmd: (subId) => `node ${waitScript} ${subId}`,
    log,
  });
  await monitor.init();

  let stopping = false;
  let tickTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let server: http.Server | undefined;

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    if (tickTimer) clearInterval(tickTimer);
    if (idleTimer) clearInterval(idleTimer);
    await monitor.flushSave().catch(() => {});
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    try {
      if (fs.existsSync(sock)) fs.unlinkSync(sock);
    } catch {
      // ignore
    }
    process.exit(0);
  };

  server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://scout');
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          fingerprint,
          subs: monitor.activeSubCount(),
          waiters: monitor.activeWaiterCount(),
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/context') {
        const body = await readJsonBody(req);
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId : '';
        const cwd = typeof body.cwd === 'string' ? body.cwd : '';
        const workspacePaths = Array.isArray(body.workspacePaths)
          ? body.workspacePaths.filter((x): x is string => typeof x === 'string')
          : undefined;
        const toolName = typeof body.toolName === 'string' ? body.toolName : undefined;
        if (!conversationId) {
          sendJson(res, 400, { error: 'conversationId is required' });
          return;
        }
        const repo = await monitor.recordContext({
          conversationId,
          cwd,
          ...(workspacePaths ? { workspacePaths } : {}),
          ...(toolName ? { toolName } : {}),
        });
        sendJson(res, 200, { repo: repo ?? null });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/drain') {
        const body = await readJsonBody(req);
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId : '';
        if (!conversationId) {
          sendJson(res, 400, { error: 'conversationId is required' });
          return;
        }
        const text = await monitor.drainConversation(conversationId);
        sendJson(res, 200, { text: text ?? null });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tool') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name : '';
        const args =
          body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : {};
        if (!name) {
          sendJson(res, 400, { error: 'tool name is required' });
          return;
        }
        const text = await monitor.callTool(name, args);
        sendJson(res, 200, { text });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/wait') {
        const rawIds = url.searchParams.get('ids') ?? '';
        const ids = rawIds.split(',').map((s) => s.trim()).filter(Boolean);
        const timeoutSec = Number(url.searchParams.get('timeout') ?? '0');
        const ac = new AbortController();
        let timedOut = false;
        let timeoutHandle: NodeJS.Timeout | undefined;
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });
        if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            ac.abort();
          }, timeoutSec * 1000);
        }
        try {
          const result = await monitor.waitFor(ids, ac.signal);
          sendJson(res, 200, result);
        } catch (err) {
          if (timedOut) {
            sendJson(res, 408, { error: `wait timed out after ${timeoutSec}s` });
          } else if (ac.signal.aborted) {
            if (!res.writableEnded) res.end();
          } else {
            sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
          }
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => void shutdown(), 20);
        return;
      }
      sendJson(res, 404, { error: `not found: ${req.method} ${url.pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: msg });
    }
  });

  const bound = await listenSocket(server, sock);
  if (!bound) {
    process.exit(0);
  }
  try {
    fs.chmodSync(sock, 0o600);
  } catch {
    // ignore
  }

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  tickTimer = setInterval(() => void monitor.tick(), TICK_MS);
  idleTimer = setInterval(() => {
    if (
      monitor.activeSubCount() === 0 &&
      monitor.activeWaiterCount() === 0 &&
      Date.now() - monitor.getLastActivityAt() > IDLE_SHUTDOWN_MS
    ) {
      void shutdown();
    }
  }, IDLE_CHECK_MS);
  void monitor.tick();
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  startDaemon().catch((err: unknown) => {
    log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
