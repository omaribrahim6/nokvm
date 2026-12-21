import { shellQuote, type TargetExecutor } from "../transport/target.js";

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
    'if python3 -c "import subprocess, sys; r = subprocess.run([\'pbpaste\'], timeout=2, capture_output=True); sys.exit(r.returncode)" 2>/dev/null; then echo "PBOARD_OK=true"; else echo "PBOARD_OK=false"; fi',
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
      `Could not reach ${exec.target.host} over SSH (exit ${res.exitCode}): ${res.stderr.trim() || "no stderr"}. Check that Remote Login is enabled on the Mac and its host key is in known_hosts.`,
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
  if (restoreMachineState !== "0" && restoreMachineState !== "false") {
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
    const r = await exec.execShell(
      "killall -9 pboard 2>/dev/null || true; sleep 0.6; python3 -c \"import subprocess, sys; r = subprocess.run(['pbpaste'], timeout=2, capture_output=True); sys.exit(r.returncode)\" 2>/dev/null && echo PBOARD_VERIFIED_OK || echo PBOARD_STILL_DEGRADED",
      { timeoutMs: 8000 },
    );
    if (r.stdout.includes("PBOARD_VERIFIED_OK")) {
      recovered.push("Restarted pboard and verified responsiveness via pbpaste");
    } else {
      warnings.push("Restarted pboard, but pbpaste probe did not verify healthy within 2s");
    }
  }

  if (options.restartScreenSharing) {
    const r = await exec.execShell(
      "sudo -n launchctl kickstart -k system/com.apple.screensharing 2>&1 || killall ScreenSharingAgent 2>&1 || true",
      { timeoutMs: 10000 },
    );
    if (r.exitCode === 0) {
      recovered.push("Restarted com.apple.screensharing / ScreenSharingAgent");
    } else {
      warnings.push(`Screen Sharing restart needed sudo or failed: ${r.stderr.trim()}`);
    }
  }

  if (options.disableRestoreMachineState) {
    const r = await exec.execShell(
      "sudo -n defaults write /Library/Preferences/com.apple.RemoteManagement RestoreMachineState -bool NO 2>&1",
      { timeoutMs: 8000 },
    );
    if (r.exitCode === 0) {
      recovered.push("Set com.apple.RemoteManagement RestoreMachineState = NO");
    } else {
      warnings.push(
        `Could not write RestoreMachineState (requires passwordless sudo or owner setup): ${r.stderr.trim()}`,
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
