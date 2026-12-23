import { ensureDaemon, requestUnix } from './daemon.ts';

type HookInput = {
  hookEventName?: string;
  conversationId?: string;
  cwd?: string;
  workspacePaths?: string[];
  toolCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
};

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function isScoutToolCall(toolCall: HookInput['toolCall']): boolean {
  if (!toolCall || typeof toolCall.name !== 'string') return false;
  if (/scout/i.test(toolCall.name)) return true;
  if (toolCall.name === 'call_mcp_tool') {
    const serverName = String(toolCall.args?.ServerName ?? '');
    return /(^|_)scout(_|$)/i.test(serverName);
  }
  return false;
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  if (!raw) {
    emit({});
    return;
  }
  const input = JSON.parse(raw) as HookInput;
  const event = input.hookEventName ?? '';
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId : '';
  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  const workspacePaths = Array.isArray(input.workspacePaths)
    ? input.workspacePaths.filter((p): p is string => typeof p === 'string')
    : undefined;

  if (!conversationId) {
    emit({});
    return;
  }

  if (event === 'SessionStart') {
    await ensureDaemon();
    await requestUnix(
      'POST',
      '/context',
      { conversationId, cwd, ...(workspacePaths ? { workspacePaths } : {}) },
      2_000,
    );
    emit({});
    return;
  }

  if (event === 'PreToolUse') {
    if (isScoutToolCall(input.toolCall)) {
      await requestUnix(
        'POST',
        '/context',
        {
          conversationId,
          cwd,
          ...(workspacePaths ? { workspacePaths } : {}),
          toolName: input.toolCall?.name,
        },
        300,
      ).catch(() => {});
    }
    emit({});
    return;
  }

  if (event === 'PreInvocation') {
    let res: { status: number; data: { text?: string | null } };
    try {
      res = await requestUnix<{ text?: string | null }>('POST', '/drain', { conversationId }, 500);
    } catch {
      await ensureDaemon();
      await requestUnix(
        'POST',
        '/context',
        { conversationId, cwd, ...(workspacePaths ? { workspacePaths } : {}) },
        1_000,
      ).catch(() => {});
      res = await requestUnix<{ text?: string | null }>('POST', '/drain', { conversationId }, 500);
    }
    const text = typeof res.data?.text === 'string' && res.data.text ? res.data.text : undefined;
    if (text) {
      emit({
        injectSteps: [{ systemMessage: { systemMessage: text } }],
      });
    } else {
      emit({});
    }
    return;
  }

  emit({});
}

main().catch(() => {
  emit({});
});
