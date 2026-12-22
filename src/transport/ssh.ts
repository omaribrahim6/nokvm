import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import type { TargetConfig } from "../config/schema.js";
import { buildSanitizedChildEnv } from "../security/secrets.js";

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function validateSshIdentityValue(value: string, field: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid SSH ${field}: must be a non-empty string.`);
  }
  if (value.startsWith("-")) {
    throw new Error(`Invalid SSH ${field} ${JSON.stringify(value)}: must not start with "-".`);
  }
  if (/[\s\0-\x1f\x7f]/.test(value)) {
    throw new Error(
      `Invalid SSH ${field} ${JSON.stringify(value)}: whitespace and control characters are not allowed.`,
    );
  }
  if (value.includes("@")) {
    throw new Error(`Invalid SSH ${field} ${JSON.stringify(value)}: "@" is not allowed.`);
  }
}

export function buildSshBaseArgs(target: TargetConfig): string[] {
  validateSshIdentityValue(target.host, "host");
  if (target.sshUser !== undefined && target.sshUser !== null) {
    validateSshIdentityValue(target.sshUser, "user");
  }

  const strictMode = target.sshHostKeyStrict === false ? "accept-new" : "yes";
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    `StrictHostKeyChecking=${strictMode}`,
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-p",
    String(target.sshPort),
  ];
  if (target.sshIdentityFile) {
    args.push("-i", target.sshIdentityFile);
  }
  const dest = target.sshUser ? `${target.sshUser}@${target.host}` : target.host;
  args.push("--", dest);
  return args;
}

export const MAX_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_TUNNEL_STDERR_CHARS = 8 * 1024;

export function runCommand(
  cmd: string,
  args: string[],
  options: { stdin?: string; timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<ExecResult> {
  const maxOutputBytes = options.maxOutputBytes ?? MAX_COMMAND_OUTPUT_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: buildSanitizedChildEnv(),
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let finished = false;

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (!finished) {
              finished = true;
              child.kill("SIGKILL");
              reject(new Error(`Command timed out after ${options.timeoutMs}ms: ${cmd}`));
            }
          }, options.timeoutMs)
        : null;

    const collect = (chunks: Buffer[]) => (d: Buffer) => {
      if (finished) return;
      outputBytes += d.length;
      if (outputBytes > maxOutputBytes) {
        finished = true;
        if (timer) clearTimeout(timer);
        child.kill("SIGKILL");
        reject(new Error(`Command output exceeded ${maxOutputBytes} bytes: ${cmd}`));
        return;
      }
      chunks.push(d);
    };

    child.stdin.on("error", () => {});
    child.stdout.on("data", collect(stdoutChunks));
    child.stderr.on("data", collect(stderrChunks));
    child.on("error", (err) => {
      if (!finished) {
        finished = true;
        if (timer) clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!finished) {
        finished = true;
        if (timer) clearTimeout(timer);
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode: code ?? 1,
        });
      }
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

export function runSshCommand(
  target: TargetConfig,
  remoteCommand: string,
  options: { stdin?: string; timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<ExecResult> {
  const args = [...buildSshBaseArgs(target), remoteCommand];
  return runCommand("ssh", args, options);
}

export async function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to allocate ephemeral TCP port"));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

export interface ManagedSshTunnel {
  localHost: string;
  localPort: number;
  close: () => void;
}

export async function openSshTunnel(
  target: TargetConfig,
  remoteHost: string,
  remotePort: number,
  timeoutMs = 10000,
): Promise<ManagedSshTunnel> {
  validateSshIdentityValue(remoteHost, "remote RFB host");
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new Error(`Invalid remote RFB port: ${String(remotePort)}`);
  }

  const localPort = await findFreeLocalPort();
  const baseArgs = buildSshBaseArgs(target);
  const dest = baseArgs[baseArgs.length - 1]!;
  const sshOptions = baseArgs.slice(0, -2);
  const args = [
    ...sshOptions,
    "-N",
    "-o",
    "ExitOnForwardFailure=yes",
    "-L",
    `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`,
    "--",
    dest,
  ];

  const child: ChildProcess = spawn("ssh", args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: buildSanitizedChildEnv(),
  });

  const killWithProcess = (): void => {
    child.kill();
  };
  process.once("exit", killWithProcess);
  child.once("close", () => process.off("exit", killWithProcess));

  let rejectSpawnError: ((err: Error) => void) | null = null;
  const spawnError = new Promise<never>((_, reject) => {
    rejectSpawnError = reject;
  });
  child.on("error", (err) => {
    if (rejectSpawnError) {
      const reject = rejectSpawnError;
      rejectSpawnError = null;
      reject(err);
    }
  });

  let stderrBuf = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderrBuf = (stderrBuf + d.toString("utf8")).slice(-MAX_TUNNEL_STDERR_CHARS);
  });

  try {
    await Promise.race([
      waitForLocalPort(localPort, child, timeoutMs, () => stderrBuf),
      spawnError,
    ]);
  } catch (err) {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        // Child failed to spawn or already exited.
      }
    }
    throw err;
  }

  return {
    localHost: "127.0.0.1",
    localPort,
    close: () => {
      if (child.exitCode !== null || child.killed) return;
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      const forceKill = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Child already exited.
          }
        }
      }, 1000);
      forceKill.unref?.();
      child.once("exit", () => clearTimeout(forceKill));
    },
  };
}

async function waitForLocalPort(
  port: number,
  child: ChildProcess,
  timeoutMs: number,
  getStderr: () => string,
): Promise<void> {
  const { createConnection } = await import("node:net");
  const deadline = Date.now() + timeoutMs;

  let exited = false;
  let exitCode: number | null = null;
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `SSH tunnel exited early (code ${exitCode}): ${getStderr().trim() || "no stderr"}`,
      );
    }
    const ok = await new Promise<boolean>((resolve) => {
      const s = createConnection({ host: "127.0.0.1", port });
      s.once("connect", () => {
        s.destroy();
        resolve(true);
      });
      s.once("error", () => {
        s.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }

  child.kill();
  throw new Error(
    `Timed out waiting for SSH tunnel on 127.0.0.1:${port}: ${getStderr().trim()}`,
  );
}
