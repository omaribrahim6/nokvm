import type { TargetConfig } from "../config/schema.js";
import { runAsAdmin } from "./admin.js";
import { shellQuote, withDeadline, type TargetExecutor } from "../transport/target.js";

export interface MacHealthReport {
  hostname: string;
  macosVersion: string;
  arch: string;
  screenSharingRunning: boolean;
  rfbListening: boolean;
  pboardHealthy: boolean;
  pboardPid: number | null;
  restoreMachineState: string;
  karabinerDriverActive: boolean;
  macosHelperAvailable: boolean;
  vhidHelperAvailable: boolean;
  consoleUser: string;
  screenLocked: boolean | null;
  issues: string[];
}

function sshFailureAdvice(target: TargetConfig, stderr: string): string {
  const port = target.sshPort === 22 ? "" : `-p ${target.sshPort} `;
  const login = `${port}${target.sshUser ? `${target.sshUser}@` : ""}${target.host}`;
  if (/Host key verification failed/i.test(stderr)) {
    return `Run \`ssh ${login}\` once to check and save the Mac's host key.`;
  }
  if (/Permission denied/i.test(stderr)) {
    return `t3nokvm signs in with an SSH key. Add yours to the Mac with \`ssh-copy-id ${login}\`.`;
  }
  return "Check that the Mac is awake and Remote Login is enabled on it.";
}

export async function inspectMacHealth(exec: TargetExecutor): Promise<MacHealthReport> {
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  const vhidPath = exec.target.vhidHelperPath ?? "/usr/local/bin/t3nokvm-vhid";
  const rfbPort = Math.trunc(exec.target.rfbPort);

  const script = [
    'echo "HOST=$(scutil --get ComputerName 2>/dev/null || hostname)"',
    'echo "VER=$(sw_vers -productVersion 2>/dev/null || echo unknown)"',
    'echo "ARCH=$(uname -m)"',
    'echo "CONSOLE_USER=$(stat -f %Su /dev/console 2>/dev/null || echo unknown)"',
    'if pgrep -x screensharingd >/dev/null 2>&1 || launchctl print system/com.apple.screensharing >/dev/null 2>&1; then echo "SS_RUNNING=true"; else echo "SS_RUNNING=false"; fi',
    `if lsof -nP -iTCP:${rfbPort} -sTCP:LISTEN >/dev/null 2>&1 || nc -z 127.0.0.1 ${rfbPort} >/dev/null 2>&1; then echo "RFB_LISTEN=true"; else echo "RFB_LISTEN=false"; fi`,
    'PBPID=$(pgrep -x pboard | head -n 1 || true); echo "PBOARD_PID=$PBPID"',
    // Probe pboard with a short timeout so a hung pboard is detected immediately without wedging!
    `if ${withDeadline(2, "pbpaste >/dev/null")}; then echo "PBOARD_OK=true"; else echo "PBOARD_OK=false"; fi`,
    'echo "RESTORE_STATE=$(defaults read /Library/Preferences/com.apple.RemoteManagement RestoreMachineState 2>/dev/null || echo unset)"',
    'if systemextensionsctl list 2>/dev/null | grep -q "Karabiner-DriverKit-VirtualHIDDevice.*activated enabled"; then echo "KARABINER_ACTIVE=true"; else echo "KARABINER_ACTIVE=false"; fi',
    `if [ -x ${shellQuote(helperPath)} ]; then echo "HELPER_OK=true"; else echo "HELPER_OK=false"; fi`,
    `if [ -x ${shellQuote(vhidPath)} ]; then echo "VHID_OK=true"; else echo "VHID_OK=false"; fi`,
    'if ioreg -n Root -d1 -a 2>/dev/null | grep -A1 CGSSessionScreenIsLocked | grep -q "<true/>"; then echo "SCREEN_LOCKED=true"; else echo "SCREEN_LOCKED=false"; fi',
  ].join("; ");

  const res = await exec.execShell(script, { timeoutMs: 12000 });
  const kv = new Map<string, string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      kv.set(line.slice(0, idx), line.slice(idx + 1).trim());
    }
  }
  if (res.exitCode !== 0 && !kv.has("HOST")) {
    throw new Error(
      `Could not reach ${exec.target.host} over SSH (exit ${res.exitCode}): ${res.stderr.trim() || "no stderr"}. ${sshFailureAdvice(exec.target, res.stderr)}`,
    );
  }

  const screenSharingRunning = kv.get("SS_RUNNING") === "true";
  const rfbListening = kv.get("RFB_LISTEN") === "true";
  const pboardHealthy = kv.get("PBOARD_OK") === "true";
  const pboardPidRaw = kv.get("PBOARD_PID") ?? "";
  const pboardPid = /^\d+$/.test(pboardPidRaw) ? Number.parseInt(pboardPidRaw, 10) : null;
  const restoreMachineState = kv.get("RESTORE_STATE") ?? "unset";
  const karabinerDriverActive = kv.get("KARABINER_ACTIVE") === "true";
  const macosHelperAvailable = kv.get("HELPER_OK") === "true";
  const vhidHelperAvailable = kv.get("VHID_OK") === "true";
  const screenLockedRaw = kv.get("SCREEN_LOCKED");
  const screenLocked =
    screenLockedRaw === "true" ? true : screenLockedRaw === "false" ? false : null;

  const issues: string[] = [];
  if (!rfbListening) {
    issues.push(
      `RFB/Screen Sharing (TCP ${rfbPort}) is not listening. Enable System Settings > General > Sharing > Screen Sharing (or Remote Management).`,
    );
  }
  if (!pboardHealthy) {
    issues.push(
      "Clipboard daemon (pboard) is unresponsive/hung. Run mac_recover_services to restart pboard without rebooting.",
    );
  }
  if (relocksOnDisconnect({ restoreMachineState })) {
    issues.push(
      "com.apple.RemoteManagement RestoreMachineState is not disabled (0); disconnecting Screen Sharing may re-lock the Mac and detach Keychain.",
    );
  }

  return {
    hostname: kv.get("HOST") ?? exec.target.host,
    macosVersion: kv.get("VER") ?? "unknown",
    arch: kv.get("ARCH") ?? "unknown",
    screenSharingRunning,
    rfbListening,
    pboardHealthy,
    pboardPid,
    restoreMachineState,
    karabinerDriverActive,
    macosHelperAvailable,
    vhidHelperAvailable,
    consoleUser: kv.get("CONSOLE_USER") ?? "unknown",
    screenLocked,
    issues,
  };
}

/** By default macOS returns to the locked screen when the last viewer that found it locked leaves. */
export function relocksOnDisconnect(health: Pick<MacHealthReport, "restoreMachineState">): boolean {
  return health.restoreMachineState !== "0" && health.restoreMachineState !== "false";
}

/** Null when the lock state cannot be read. */
export async function isScreenLocked(exec: TargetExecutor): Promise<boolean | null> {
  const res = await exec.execShell(
    'if ioreg -n Root -d1 -a | grep -A1 CGSSessionScreenIsLocked | grep -q "<true/>"; then echo LOCKED; else echo UNLOCKED; fi',
    { timeoutMs: 5000 },
  );
  if (res.stdout.includes("UNLOCKED")) return false;
  return res.stdout.includes("LOCKED") ? true : null;
}

export interface ServiceRecoveryResult {
  recovered: string[];
  warnings: string[];
}

/**
 * Heals common macOS remote-control failure modes without rebooting:
 * 1. Hung `pboard` pasteboard daemon (the exact failure Theo hit in x.com/theo/status/2134454089320923422)
 * 2. Stuck `screensharingd` / `ScreenSharingAgent`
 * 3. Missing `RestoreMachineState = NO` preference that re-locks screen on disconnect
 * 4. Optional `caffeinate` assertion to prevent headless display/system sleep
 */
export async function recoverMacServices(
  exec: TargetExecutor,
  options: {
    restartPboard?: boolean;
    restartScreenSharing?: boolean;
    disableRestoreMachineState?: boolean;
    keepAwakeSeconds?: number;
  } = {},
): Promise<ServiceRecoveryResult> {
  const recovered: string[] = [];
  const warnings: string[] = [];

  if (options.restartPboard ?? true) {
    // Restarting pboard loses whatever the user has copied, so leave a responsive one alone.
    const probe = withDeadline(2, "pbpaste >/dev/null");
    const r = await exec.execShell(
      `if ${probe}; then echo PBOARD_ALREADY_OK; else killall -9 pboard 2>/dev/null; sleep 0.6; ${probe} && echo PBOARD_VERIFIED_OK || echo PBOARD_STILL_DEGRADED; fi`,
      { timeoutMs: 10000 },
    );
    if (r.stdout.includes("PBOARD_VERIFIED_OK")) {
      recovered.push("Restarted pboard and verified responsiveness via pbpaste");
    } else if (!r.stdout.includes("PBOARD_ALREADY_OK")) {
      warnings.push("Restarted pboard, but pbpaste probe did not verify healthy within 2s");
    }
  }

  if (options.restartScreenSharing) {
    const r = await runAsAdmin(exec, "launchctl kickstart -k system/com.apple.screensharing", {
      timeoutMs: 10000,
    });
    if (r.exitCode === 0) {
      recovered.push("Restarted com.apple.screensharing");
    } else {
      warnings.push(`Could not restart Screen Sharing: ${r.stderr.trim()}`);
    }
  }

  if (options.disableRestoreMachineState) {
    const r = await runAsAdmin(
      exec,
      "defaults write /Library/Preferences/com.apple.RemoteManagement RestoreMachineState -bool NO",
      { timeoutMs: 8000 },
    );
    if (r.exitCode === 0) {
      recovered.push("Set com.apple.RemoteManagement RestoreMachineState = NO");
    } else {
      warnings.push(
        `Could not write RestoreMachineState (needs an administrator account): ${r.stderr.trim()}`,
      );
    }
  }

  if (options.keepAwakeSeconds && options.keepAwakeSeconds > 0) {
    const secs = Math.min(86400, Math.round(options.keepAwakeSeconds));
    await exec.execShell(
      `nohup caffeinate -dimsu -t ${secs} </dev/null >/dev/null 2>&1 &`,
      { timeoutMs: 5000 },
    );
    recovered.push(`Started caffeinate keep-awake assertion for ${secs}s`);
  }

  return { recovered, warnings };
}
