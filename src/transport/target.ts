import { userInfo } from "node:os";
import type { TargetConfig } from "../config/schema.js";
import { RfbClient } from "../rfb/client.js";
import { resolveSecret } from "../security/secrets.js";
import {
  openSshTunnel,
  runCommand,
  runSshCommand,
  type ExecResult,
  type ManagedSshTunnel,
} from "./ssh.js";

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Wraps a Mac shell command so it and its children are killed after `seconds`, exiting 124. Uses
 * perl because macOS has no `timeout`, and its python3 is a stub until Xcode tools are installed.
 */
export function withDeadline(seconds: number, command: string): string {
  const perl =
    "my $s = shift; my $p = fork; exit 127 unless defined $p; " +
    "if (!$p) { setpgrp; exec @ARGV; exit 127 } " +
    "$SIG{ALRM} = sub { kill 9, -$p; exit 124 }; alarm $s; waitpid $p, 0; exit($? & 127 ? 1 : $? >> 8)";
  return `/usr/bin/perl -e ${shellQuote(perl)} ${seconds} /bin/sh -c ${shellQuote(command)}`;
}

function isLoopbackRfbHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (!ipv4Match) return false;
  const octets = ipv4Match.slice(1).map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  return octets[0] === 127;
}

/** Local OS username, used only when a target has no explicit sshUser/rfbUsername. */
export function defaultLocalUsername(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env["USER"] ?? env["USERNAME"];
  if (fromEnv) return fromEnv;
  try {
    return userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuses RFB transports that would expose credentials: direct non-loopback RFB without an
 * explicit plaintext opt-in, or an SSH tunnel without strict host key checking.
 */
export function assertRfbTransportAllowed(target: TargetConfig): void {
  const usesTunnel = target.mode === "ssh" && Boolean(target.rfbTunnelOverSsh);
  if (!usesTunnel && target.rfbAllowPlaintextLan !== true && !isLoopbackRfbHost(target.rfbHost)) {
    throw new Error(
      `Refusing direct non-loopback RFB connection to "${target.rfbHost}" for target "${target.id}" with rfbTunnelOverSsh disabled. Enable the SSH tunnel or explicitly set rfbAllowPlaintextLan: true.`,
    );
  }
  if (usesTunnel && target.sshHostKeyStrict === false) {
    throw new Error(
      `Refusing to send RFB credentials over an SSH tunnel for target "${target.id}" with sshHostKeyStrict=false. Set sshHostKeyStrict: true first.`,
    );
  }
}

export interface RfbConnection {
  client: RfbClient;
  tunnel: ManagedSshTunnel | null;
  close: () => void;
}

/** Runs actions on connections that outlive a single action. */
export interface RfbConnections {
  use<T>(target: TargetConfig, fn: (client: RfbClient) => Promise<T>): Promise<T>;
}

/** A normal login takes 1 to 3 seconds. */
const SLOW_CONNECT_MS = 4000;

/**
 * macOS opens the clipboard before it answers the first viewer, so a frozen `pboard` makes the login
 * hang (measured on macOS 15.7.4, 2026-12-22). When a login is slow, checks for that and says so.
 */
async function failFastIfClipboardFrozen(
  target: TargetConfig,
  connecting: Promise<void>,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const frozen = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      new TargetExecutor(target).execShell(withDeadline(2, "pbpaste >/dev/null")).then(
        (res) => {
          if (res.exitCode !== 124) return;
          reject(
            new Error(
              `The clipboard service (pboard) on "${target.id}" is frozen, and macOS cannot start Screen Sharing until it restarts. Run \`t3nokvm recover --target ${target.id}\` (or mac_recover_services), then try again.`,
            ),
          );
        },
        () => undefined,
      );
    }, SLOW_CONNECT_MS);
  });
  try {
    await Promise.race([connecting, frozen]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * macOS 26 ignores clicks and keys during the first 2.0 seconds of a connection, unless another one
 * is already open. macOS 15 does not (measured on 26.7.3 and 15.8.3, 2026-12-23).
 */
const IGNORED_INPUT_MS = 2500;

async function waitUntilInputWorks(target: TargetConfig, connectedAtMs: number): Promise<void> {
  const version = await new TargetExecutor(target)
    .execShell("sw_vers -productVersion", { timeoutMs: 8000 })
    .catch(() => null);
  if (Number.parseInt(version?.stdout ?? "", 10) < 26) return;
  const remainingMs = connectedAtMs + IGNORED_INPUT_MS - Date.now();
  if (remainingMs > 0) await new Promise((r) => setTimeout(r, remainingMs));
}

/** Opens an authenticated Screen Sharing connection, through an SSH tunnel when configured. */
export async function openRfbConnection(target: TargetConfig): Promise<RfbConnection> {
  assertRfbTransportAllowed(target);
  let tunnel: ManagedSshTunnel | null = null;
  const client = new RfbClient();
  const close = (): void => {
    client.close();
    tunnel?.close();
  };

  try {
    let host = target.rfbHost;
    let port = target.rfbPort;

    if (target.mode === "ssh" && target.rfbTunnelOverSsh) {
      tunnel = await openSshTunnel(target, target.rfbHost, target.rfbPort);
      host = tunnel.localHost;
      port = tunnel.localPort;
    }

    const passwordRef = target.rfbPasswordRef ?? target.loginPasswordRef;
    const password = passwordRef
      ? resolveSecret(passwordRef, `RFB/Screen Sharing password for ${target.id}`)
      : undefined;

    await failFastIfClipboardFrozen(
      target,
      client.connect({
        host,
        port,
        username: target.rfbUsername ?? target.sshUser ?? defaultLocalUsername(),
        password,
        ignoreClipboard: true,
        allowInsecureAuth: target.rfbAllowInsecureAuth ?? false,
      }),
    );
    const connectedAtMs = Date.now();
    client.delayFirstInput(() => waitUntilInputWorks(target, connectedAtMs));
    return { client, tunnel, close };
  } catch (err) {
    close();
    throw err;
  }
}

export class TargetExecutor {
  constructor(
    public readonly target: TargetConfig,
    private readonly rfbConnections?: RfbConnections,
  ) {}

  async execShell(
    script: string,
    options: { stdin?: string; timeoutMs?: number; nonLogin?: boolean; maxOutputBytes?: number } = {},
  ): Promise<ExecResult> {
    const shellFlag = options.nonLogin ? "-c" : "-lc";
    const commandOptions = {
      stdin: options.stdin,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes,
    };
    if (this.target.mode === "ssh") {
      return runSshCommand(this.target, `sh ${shellFlag} ${shellQuote(script)}`, commandOptions);
    }
    if (process.platform !== "darwin") {
      throw new Error(
        `Target "${this.target.id}" is mode="local" but this controller is ${process.platform}, not macOS. Point it at your Mac with: t3nokvm init --target ${this.target.id} --host <mac-ip> --user <mac-user>`,
      );
    }
    return runCommand("/bin/sh", [shellFlag, script], commandOptions);
  }

  async withRfb<T>(fn: (client: RfbClient) => Promise<T>): Promise<T> {
    if (this.rfbConnections) return this.rfbConnections.use(this.target, fn);
    const { client, close } = await openRfbConnection(this.target);
    try {
      const result = await fn(client);
      await client.confirmInput();
      return result;
    } finally {
      close();
    }
  }
}
