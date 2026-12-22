import { withDeadline, type TargetExecutor } from "../transport/target.js";
import type { ExecResult } from "../transport/ssh.js";

const MAX_CLIPBOARD_BYTES = 64 * 1024;
const CLIPBOARD_DEADLINE_SECONDS = 2;

/** pbcopy and pbpaste corrupt non-ASCII text unless the locale says UTF-8. */
function clipboardCommand(command: string): string {
  return withDeadline(CLIPBOARD_DEADLINE_SECONDS, `export LC_ALL= LC_CTYPE=UTF-8; ${command}`);
}

function clipboardError(action: "pull" | "push", res: ExecResult): Error {
  const reason =
    res.exitCode === 124
      ? `pboard timed out after ${CLIPBOARD_DEADLINE_SECONDS}s (pasteboard service may be hung)`
      : res.stderr.trim() || `exit ${res.exitCode}`;
  return new Error(`Clipboard ${action} failed: ${reason}`);
}

/**
 * Explicit, isolated clipboard push/pull with strict 2-second deadline.
 * Never coupled to the RFB video/input loop, so a hung macOS `pboard` daemon
 * fails fast here without ever stalling screen control.
 */
export async function pullMacClipboard(
  exec: TargetExecutor,
  maxBytes = MAX_CLIPBOARD_BYTES,
): Promise<{ ok: boolean; text: string; truncated: boolean }> {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("Clipboard maxBytes must be a positive integer.");
  }
  const limit = Math.min(maxBytes, MAX_CLIPBOARD_BYTES);
  const res = await exec.execShell(clipboardCommand(`pbpaste | head -c ${limit}`), { timeoutMs: 5000 });
  if (res.exitCode !== 0) throw clipboardError("pull", res);
  const truncated = Buffer.byteLength(res.stdout, "utf8") >= limit;
  return { ok: true, text: res.stdout, truncated };
}

export async function pushMacClipboard(
  exec: TargetExecutor,
  text: string,
): Promise<{ ok: boolean; byteLength: number }> {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_CLIPBOARD_BYTES) {
    throw new Error(`Clipboard payload exceeds ${MAX_CLIPBOARD_BYTES} byte limit (got ${bytes}).`);
  }

  const res = await exec.execShell(clipboardCommand("pbcopy"), { stdin: text, timeoutMs: 5000 });
  if (res.exitCode !== 0) throw clipboardError("push", res);
  return { ok: true, byteLength: bytes };
}
