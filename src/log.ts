export const LOG_TAIL = 200;

// timestamps dropped, then the error lines with what led up to them, a grep, or the tail
export function trimLog(raw: string, opts: { tail?: number; grep?: string; errors?: boolean }): string {
  const lines = raw.split('\n').map((l) => l.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
  if (opts.grep) {
    const re = new RegExp(opts.grep, 'i');
    return lines.filter((l) => re.test(l)).slice(-(opts.tail ?? LOG_TAIL)).join('\n');
  }
  if (opts.errors) {
    const keep = new Set<number>();
    lines.forEach((l, i) => {
      if (/##\[error\]|error(\[|:)|FAIL|panicked/i.test(l)) for (let k = Math.max(0, i - 20); k <= Math.min(lines.length - 1, i + 3); k++) keep.add(k);
    });
    if (keep.size) {
      const out: string[] = [];
      let last = -2;
      for (const i of [...keep].sort((a, b) => a - b)) {
        if (i !== last + 1) out.push(`… (line ${i + 1})`);
        out.push(lines[i]!);
        last = i;
      }
      return out.slice(-(opts.tail ?? LOG_TAIL * 2)).join('\n');
    }
  }
  const tail = opts.tail ?? LOG_TAIL;
  return (lines.length > tail ? [`… ${lines.length - tail} earlier lines`, ...lines.slice(-tail)] : lines).join('\n');
}
