import http from 'node:http';
import { ensureDaemon } from './daemon.ts';
import { socketPath } from './paths.ts';

function parseArgs(argv: string[]): { ids: string[]; timeoutSec: number } {
  const ids: string[] = [];
  let timeoutSec = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--timeout') {
      const next = Number(argv[++i]);
      if (!Number.isFinite(next) || next < 0) {
        throw new Error('--timeout takes a non-negative number of seconds');
      }
      timeoutSec = next;
    } else if (arg.startsWith('--timeout=')) {
      const next = Number(arg.slice('--timeout='.length));
      if (!Number.isFinite(next) || next < 0) {
        throw new Error('--timeout takes a non-negative number of seconds');
      }
      timeoutSec = next;
    } else if (!arg.startsWith('-')) {
      for (const part of arg.split(',')) {
        const trimmed = part.trim();
        if (trimmed) ids.push(trimmed);
      }
    }
  }
  if (!ids.length) {
    throw new Error('usage: node wait.ts <watch-id...> [--timeout <seconds>]');
  }
  return { ids, timeoutSec };
}

async function main(): Promise<void> {
  const { ids, timeoutSec } = parseArgs(process.argv.slice(2));
  await ensureDaemon();

  const query = new URLSearchParams({ ids: ids.join(',') });
  if (timeoutSec > 0) query.set('timeout', String(timeoutSec));

  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: socketPath(),
        path: `/wait?${query.toString()}`,
        method: 'GET',
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data: { text?: string; error?: string } = {};
          try {
            data = JSON.parse(raw) as { text?: string; error?: string };
          } catch {
            data = { text: raw };
          }
          if (res.statusCode === 200) {
            if (data.text) process.stdout.write(`${data.text}\n`);
            resolve();
          } else {
            reject(new Error(data.error ?? `wait failed with http ${res.statusCode}`));
          }
        });
      },
    );

    const onSignal = (code: number) => {
      req.destroy();
      process.exit(code);
    };
    process.once('SIGINT', () => onSignal(130));
    process.once('SIGTERM', () => onSignal(143));

    req.on('error', reject);
    req.end();
  });
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
