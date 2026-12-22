import { resolveSecret } from "../security/secrets.js";
import type { ExecResult } from "../transport/ssh.js";
import type { TargetExecutor } from "../transport/target.js";

/**
 * Runs one fixed command as root on the Mac. Uses passwordless sudo when the Mac allows it, and
 * otherwise the owner's configured login password, sent over stdin. `-k` keeps sudo from caching
 * it for later sessions. `command` must be a single command without shell operators.
 */
export async function runAsAdmin(
  exec: TargetExecutor,
  command: string,
  options: { stdin?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
  const stdin = options.stdin ?? "";
  const { loginPasswordRef, id } = exec.target;
  if (!loginPasswordRef) {
    return exec.execShell(`sudo -n ${command}`, { ...options, stdin, nonLogin: true });
  }
  if (exec.target.mode === "ssh" && exec.target.sshHostKeyStrict === false) {
    throw new Error(
      `Refusing to send the administrator password over SSH for target "${id}" with sshHostKeyStrict=false. Set sshHostKeyStrict: true first.`,
    );
  }
  const password = resolveSecret(loginPasswordRef, `administrator password for ${id}`);
  return exec.execShell(
    `if sudo -n true 2>/dev/null; then IFS= read -r _; sudo -n ${command}; else sudo -k -S -p '' ${command}; fi`,
    { ...options, stdin: `${password}\n${stdin}`, nonLogin: true },
  );
}
