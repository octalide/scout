import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AGY_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.dirname(AGY_DIR);

export function stateDir(): string {
  return process.env.SCOUT_STATE_DIR || path.join(os.homedir(), '.cache', 'scout-agy');
}

export function socketPath(): string {
  if (process.env.SCOUT_STATE_DIR) return path.join(stateDir(), 'scout.sock');
  if (process.env.XDG_RUNTIME_DIR) return path.join(process.env.XDG_RUNTIME_DIR, 'scout-agy.sock');
  return path.join(stateDir(), 'scout.sock');
}

export function statePath(): string {
  return path.join(stateDir(), 'state.json');
}

export function waitScriptPath(): string {
  return fileURLToPath(new URL('./wait.ts', import.meta.url));
}

export function daemonScriptPath(): string {
  return fileURLToPath(new URL('./daemon.ts', import.meta.url));
}

// version + source mtimes so clients restart a stale daemon after scout updates
export function codeFingerprint(): string {
  const hash = createHash('sha256');
  try {
    const pkg = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8');
    const version = (JSON.parse(pkg) as { version?: string }).version ?? '0.0.0';
    hash.update(`v:${version}\n`);
  } catch {
    hash.update('v:unknown\n');
  }
  for (const dir of [AGY_DIR, path.join(ROOT_DIR, 'src')]) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const full = path.join(dir, file);
      try {
        const st = fs.statSync(full);
        hash.update(`${path.relative(ROOT_DIR, full)}:${st.mtimeMs}:${st.size}\n`);
      } catch {
        continue;
      }
    }
  }
  return hash.digest('hex').slice(0, 16);
}
