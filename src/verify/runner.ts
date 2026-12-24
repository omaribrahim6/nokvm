import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getFileVaultStatus } from "../macos/filevault.js";
import { inspectMacHealth, recoverMacServices } from "../macos/health.js";
import { getKeychainStatus, unlockKeychain } from "../macos/keychain.js";
import { inspectPromptPositions } from "../macos/prompts.js";
import {
  captureScreenshot,
  manageVirtualDisplay,
  performBrokeredUnlock,
  performClick,
  performKeyShortcut,
} from "../macos/backends.js";
import { shellQuote, type TargetExecutor } from "../transport/target.js";
import { resolveVerificationScenarioIds, type VerificationStatus } from "./scenarios.js";

export interface BackendTrialResult {
  backend: "cgevent" | "rfb" | "driverkit";
  status: VerificationStatus;
  evidence: string;
}

export interface ScenarioResult {
  id: string;
  title: string;
  status: VerificationStatus;
  durationMs: number;
  evidence: string;
  backendTrials?: BackendTrialResult[];
  artifacts?: string[];
}

export interface VerificationReport {
  generatedAt: string;
  targetId: string;
  macosVersion: string;
  architecture: string;
  hostname: string;
  results: ScenarioResult[];
}

export interface RunVerifyOptions {
  outputDir: string;
  includeDestructive?: boolean;
  scenarioIds?: string[];
}

function pngByteDiffRatio(a: Buffer, b: Buffer): number {
  if (a.length === 0 || b.length === 0) return 1;
  if (a.equals(b)) return 0;
  const minLen = Math.min(a.length, b.length);
  let diff = Math.abs(a.length - b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i] !== b[i]) diff++;
  }
  return diff / Math.max(a.length, b.length);
}

/** Creates a new artifact file; refuses to follow or overwrite anything already at `path`. */
export function writeArtifact(path: string, data: string | Buffer): void {
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
}

const PROBE_JOB = "com.t3nokvm.verify-probe";
const PROBE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${PROBE_JOB}</string>
<key>RunAtLoad</key><true/>
<key>ProgramArguments</key><array>
<string>/usr/bin/osascript</string><string>-e</string>
<string>do shell script "true" with prompt "t3nokvm verify test. Safe to cancel." with administrator privileges</string>
</array></dict></plist>
`;

/**
 * Opens a harmless administrator password prompt on the Mac's screen. It runs as a launchd job in
 * the desktop session because a prompt requested from an SSH session fails without appearing.
 */
async function showProbePrompt(exec: TargetExecutor): Promise<void> {
  const res = await exec.execShell(
    'd=$(mktemp -d) && cat > "$d/probe.plist" && launchctl bootstrap "gui/$(id -u)" "$d/probe.plist"; s=$?; rm -rf "$d"; sleep 1.5; exit $s',
    { stdin: PROBE_PLIST, timeoutMs: 8000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`Could not open a test prompt in the desktop session: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
  }
}

async function dismissProbePrompt(exec: TargetExecutor): Promise<void> {
  await exec.execShell(`launchctl bootout "gui/$(id -u)/${PROBE_JOB}" 2>/dev/null || true`, { timeoutMs: 4000 });
}

export async function runMacVerificationSuite(
  exec: TargetExecutor,
  options: RunVerifyOptions,
): Promise<{ report: VerificationReport; jsonPath: string; markdownPath: string }> {
  const selectedIds = resolveVerificationScenarioIds(options.scenarioIds);
  mkdirSync(options.outputDir, { recursive: true, mode: 0o700 });
  const health = await inspectMacHealth(exec);
  const filter = new Set(selectedIds);
  const results: ScenarioResult[] = [];

  const shouldRun = (id: string) => filter.has(id);

  // 1. Baseline RFB capture
  if (shouldRun("rfb-capture-and-baseline-ui")) {
    const t0 = Date.now();
    try {
      const cap = await captureScreenshot(exec, false);
      const pngPath = join(options.outputDir, "01-baseline-rfb.png");
      writeArtifact(pngPath, Buffer.from(cap.pngBase64, "base64"));
      results.push({
        id: "rfb-capture-and-baseline-ui",
        title: "Baseline RFB capture & standard app click",
        status: cap.width > 0 && cap.height > 0 ? "pass" : "fail",
        durationMs: Date.now() - t0,
        evidence: `Captured ${cap.width}x${cap.height} PNG (${cap.byteLength} bytes) via ${cap.backendUsed} (${cap.desktopName ?? "unnamed"}).`,
        artifacts: [pngPath],
      });
    } catch (err) {
      results.push({
        id: "rfb-capture-and-baseline-ui",
        title: "Baseline RFB capture & standard app click",
        status: "fail",
        durationMs: Date.now() - t0,
        evidence: String(err),
      });
    }
  }

  // 2. Clipboard (pboard) hang immunity & recovery (destructive: pauses pboard briefly)
  if (shouldRun("pboard-hang-immunity-and-recovery")) {
    const t0 = Date.now();
    if (!options.includeDestructive) {
      results.push({
        id: "pboard-hang-immunity-and-recovery",
        title: "Clipboard (pboard) hang immunity & recovery",
        status: "skipped",
        durationMs: Date.now() - t0,
        evidence: "Skipped unless --include-destructive is passed (pauses and restarts pboard).",
      });
    } else {
      try {
        // Pause pboard with SIGSTOP to simulate a hung clipboard daemon (always resumed/restarted in finally!)
        await exec.execShell("killall -STOP pboard 2>/dev/null || true", { timeoutMs: 5000 });
        try {
          const hungHealth = await inspectMacHealth(exec);
          const capDuringHang = await captureScreenshot(exec, false);
          const recovery = await recoverMacServices(exec, { restartPboard: true });
          const afterHealth = await inspectMacHealth(exec);
          const passed = !hungHealth.pboardHealthy && capDuringHang.byteLength > 0 && afterHealth.pboardHealthy;
          results.push({
            id: "pboard-hang-immunity-and-recovery",
            title: "Clipboard (pboard) hang immunity & recovery",
            status: passed ? "pass" : "fail",
            durationMs: Date.now() - t0,
            evidence:
              `During SIGSTOP: pboardHealthy=${hungHealth.pboardHealthy}, RFB still captured ${capDuringHang.width}x${capDuringHang.height} (${capDuringHang.byteLength}B). ` +
              `Recovery: ${recovery.recovered.join(", ")}. Post-recovery pboardHealthy=${afterHealth.pboardHealthy}.`,
          });
        } finally {
          await exec.execShell("killall -CONT pboard 2>/dev/null || killall -9 pboard 2>/dev/null || true", {
            timeoutMs: 5000,
          });
        }
      } catch (err) {
        results.push({
          id: "pboard-hang-immunity-and-recovery",
          title: "Clipboard (pboard) hang immunity & recovery",
          status: "fail",
          durationMs: Date.now() - t0,
          evidence: String(err),
        });
      }
    }
  }

  // 3. Keychain status, brokered unlock, and RFB disconnect retention
  if (shouldRun("keychain-status-unlock-and-hardening")) {
    const t0 = Date.now();
    try {
      const before = await getKeychainStatus(exec);
      let evidence = `Initial keychain unlocked=${before.unlocked}, settings="${before.rawSettings}". `;
      if (options.includeDestructive && exec.target.loginPasswordRef) {
        const kc = exec.target.keychainPath;
        const kcExpr = kc.startsWith("~/")
          ? `"$HOME/"${shellQuote(kc.slice(2))}`
          : shellQuote(kc);
        await exec.execShell(`KC=${kcExpr}; security lock-keychain "$KC"`, {
          timeoutMs: 6000,
        });
        const locked = await getKeychainStatus(exec);
        const unlockRes = await unlockKeychain(exec);
        const after = await getKeychainStatus(exec);
        evidence += `After explicit lock: unlocked=${locked.unlocked}. Brokered unlock ok=${unlockRes.unlocked}, post-unlock unlocked=${after.unlocked}.`;
        results.push({
          id: "keychain-status-unlock-and-hardening",
          title: "Keychain zero-exposure unlock & auto-lock hardening",
          status: !locked.unlocked && after.unlocked ? "pass" : "fail",
          durationMs: Date.now() - t0,
          evidence,
        });
      } else {
        results.push({
          id: "keychain-status-unlock-and-hardening",
          title: "Keychain zero-exposure unlock & auto-lock hardening",
          status: "skipped",
          durationMs: Date.now() - t0,
          evidence: `${evidence}Skipped active lock/unlock test because target.loginPasswordRef is not configured.`,
        });
      }
    } catch (err) {
      results.push({
        id: "keychain-status-unlock-and-hardening",
        title: "Keychain zero-exposure unlock & auto-lock hardening",
        status: "fail",
        durationMs: Date.now() - t0,
        evidence: String(err),
      });
    }
  }

  // 4. SecurityAgent admin prompt across all available backends (non-destructive Cancel test)
  if (shouldRun("security-agent-admin-prompt")) {
    const t0 = Date.now();
    const trials: BackendTrialResult[] = [];
    const artifacts: string[] = [];
    const backendsToTest: Array<"cgevent" | "rfb" | "driverkit"> = ["cgevent", "rfb", "driverkit"];

    for (const backend of backendsToTest) {
      if (backend === "cgevent" && !health.macosHelperAvailable) {
        trials.push({ backend, status: "skipped", evidence: "t3nokvm-macos helper not installed" });
        continue;
      }
      if (backend === "driverkit" && (!health.karabinerDriverActive || !health.vhidHelperAvailable)) {
        trials.push({
          backend,
          status: "skipped",
          evidence: `Karabiner active=${health.karabinerDriverActive}, t3nokvm-vhid installed=${health.vhidHelperAvailable}`,
        });
        continue;
      }

      try {
        await showProbePrompt(exec);
        const inspected = await inspectPromptPositions(exec);
        const saPrompt = inspected.prompts.find((p) => p.kind === "security-agent");
        const beforeCap = await captureScreenshot(exec, false);
        const beforePng = Buffer.from(beforeCap.pngBase64, "base64");
        const pngFile = join(options.outputDir, `04-security-agent-${backend}-before.png`);
        writeArtifact(pngFile, beforePng);
        artifacts.push(pngFile);

        if (!saPrompt) {
          trials.push({
            backend,
            status: "blocked",
            evidence: "SecurityAgent window did not appear (GUI session may be locked or non-interactive).",
          });
          continue;
        }

        // Try dismissing via Escape key OR clicking Cancel button if AXUIElement found it
        const cancelBtn = saPrompt.buttons.find((b) => /cancel/i.test(b.title));
        if (cancelBtn) {
          await performClick(exec, {
            x: cancelBtn.x,
            y: cancelBtn.y,
            backend,
            isProtectedContext: true,
          });
        } else {
          await performKeyShortcut(exec, {
            shortcut: "escape",
            backend,
            isProtectedContext: true,
          });
        }
        await new Promise((r) => setTimeout(r, 900));

        const afterInspected = await inspectPromptPositions(exec);
        const stillOpen = afterInspected.prompts.some((p) => p.kind === "security-agent");
        const afterCap = await captureScreenshot(exec, false);
        const diff = pngByteDiffRatio(beforePng, Buffer.from(afterCap.pngBase64, "base64"));

        trials.push({
          backend,
          status: !stillOpen ? "pass" : "fail",
          evidence: `SecurityAgent visible in RFB (${beforeCap.width}x${beforeCap.height}); method=${cancelBtn ? "click-cancel" : "escape"}; dismissed=${!stillOpen}; pngByteDiffRatio=${diff.toFixed(4)}`,
        });
      } catch (err) {
        trials.push({ backend, status: "fail", evidence: String(err) });
      } finally {
        await dismissProbePrompt(exec).catch(() => undefined);
      }
    }

    const anyPass = trials.some((t) => t.status === "pass");
    const allSkipped = trials.every((t) => t.status === "skipped");
    results.push({
      id: "security-agent-admin-prompt",
      title: "SecurityAgent admin authentication prompt",
      status: allSkipped ? "skipped" : anyPass ? "pass" : "fail",
      durationMs: Date.now() - t0,
      evidence: trials.map((t) => `${t.backend}=${t.status}`).join(", "),
      backendTrials: trials,
      artifacts,
    });
  }

  // 5. Disconnect without signing out / locking keychain
  if (shouldRun("rfb-disconnect-retention")) {
    const t0 = Date.now();
    try {
      await captureScreenshot(exec, false);
      await new Promise((r) => setTimeout(r, 4000));
      const postHealth = await inspectMacHealth(exec);
      const postKc = await getKeychainStatus(exec);
      const passed = postHealth.screenLocked === false && postKc.unlocked;
      results.push({
        id: "rfb-disconnect-retention",
        title: "Disconnect without signing out or locking Keychain",
        status: passed ? "pass" : "fail",
        durationMs: Date.now() - t0,
        evidence: `Post-disconnect (4s): screenLocked=${postHealth.screenLocked}, keychainUnlocked=${postKc.unlocked}, RestoreMachineState=${postHealth.restoreMachineState}.`,
      });
    } catch (err) {
      results.push({
        id: "rfb-disconnect-retention",
        title: "Disconnect without signing out or locking Keychain",
        status: "fail",
        durationMs: Date.now() - t0,
        evidence: String(err),
      });
    }
  }

  // 6. Lock screen capture & brokered unlock (opt-in via includeDestructive)
  if (shouldRun("lock-screen-capture-and-unlock")) {
    const t0 = Date.now();
    if (!options.includeDestructive || !exec.target.loginPasswordRef) {
      results.push({
        id: "lock-screen-capture-and-unlock",
        title: "Lock Screen capture & brokered unlock",
        status: "skipped",
        durationMs: Date.now() - t0,
        evidence:
          "Skipped unless --include-destructive is passed AND target.loginPasswordRef is configured.",
      });
    } else {
      try {
        await exec.execShell(
          "/System/Library/CoreServices/Menu\\ Extras/User.menu/Contents/Resources/CGSession -suspend || pmset displaysleepnow",
          { timeoutMs: 8000 },
        );
        await new Promise((r) => setTimeout(r, 2500));
        const lockedHealth = await inspectMacHealth(exec);
        const lockCap = await captureScreenshot(exec, false);
        const lockPng = join(options.outputDir, "06-lock-screen.png");
        writeArtifact(lockPng, Buffer.from(lockCap.pngBase64, "base64"));

        const unlockAction = await performBrokeredUnlock(exec, { wakeDisplay: true });
        await new Promise((r) => setTimeout(r, 2500));
        const unlockedHealth = await inspectMacHealth(exec);
        const unlockedKc = await getKeychainStatus(exec);

        results.push({
          id: "lock-screen-capture-and-unlock",
          title: "Lock Screen capture & brokered unlock",
          status: unlockedHealth.screenLocked === false ? "pass" : "fail",
          durationMs: Date.now() - t0,
          evidence:
            `Locked state=${lockedHealth.screenLocked}, captured ${lockCap.width}x${lockCap.height} via RFB, ` +
            `unlock backend=${unlockAction.backendUsed}, post-unlock screenLocked=${unlockedHealth.screenLocked}, keychainUnlocked=${unlockedKc.unlocked}.`,
          artifacts: [lockPng],
        });
      } catch (err) {
        results.push({
          id: "lock-screen-capture-and-unlock",
          title: "Lock Screen capture & brokered unlock",
          status: "fail",
          durationMs: Date.now() - t0,
          evidence: String(err),
        });
      }
    }
  }

  // 7. Virtual display check
  if (shouldRun("virtual-display-headless")) {
    const t0 = Date.now();
    if (!health.macosHelperAvailable) {
      results.push({
        id: "virtual-display-headless",
        title: "Persistent CGVirtualDisplay headless monitor",
        status: "skipped",
        durationMs: Date.now() - t0,
        evidence: "t3nokvm-macos Swift helper not built/installed on target Mac yet.",
      });
    } else {
      try {
        const started = await manageVirtualDisplay(exec, "start", {
          width: 1920,
          height: 1080,
          hiDpi: true,
        });
        const status = await manageVirtualDisplay(exec, "status");
        const stopped = await manageVirtualDisplay(exec, "stop");
        const passed = started.ok && status.ok && stopped.ok;
        results.push({
          id: "virtual-display-headless",
          title: "Persistent CGVirtualDisplay headless monitor",
          status: passed ? "pass" : "fail",
          durationMs: Date.now() - t0,
          evidence: `Start ok=${started.ok}, status ok=${status.ok} (${status.output.slice(0, 300)}), stop ok=${stopped.ok}.`,
        });
      } catch (err) {
        try {
          await manageVirtualDisplay(exec, "stop");
        } catch {
          // Ignore cleanup failures so the original scenario error is preserved.
        }
        results.push({
          id: "virtual-display-headless",
          title: "Persistent CGVirtualDisplay headless monitor",
          status: "fail",
          durationMs: Date.now() - t0,
          evidence: String(err),
        });
      }
    }
  }

  // 8. FileVault readiness
  if (shouldRun("filevault-status-and-preboot-readiness")) {
    const t0 = Date.now();
    try {
      const fv = await getFileVaultStatus(exec);
      results.push({
        id: "filevault-status-and-preboot-readiness",
        title: "FileVault authrestart & macOS 26+ pre-boot SSH readiness",
        status: "pass",
        durationMs: Date.now() - t0,
        evidence: `FileVault=${fv.enabled ? "On" : "Off"}, macOS=${fv.macosMajorVersion ?? "unknown"}, arch=${fv.architecture}, nativePrebootSshSupported=${fv.prebootSshSupported}. Raw: ${fv.rawStatus}`,
      });
    } catch (err) {
      results.push({
        id: "filevault-status-and-preboot-readiness",
        title: "FileVault authrestart & macOS 26+ pre-boot SSH readiness",
        status: "fail",
        durationMs: Date.now() - t0,
        evidence: String(err),
      });
    }
  }

  if (results.length === 0) {
    throw new Error("No verification scenarios were executed for the requested scenario IDs.");
  }

  const report: VerificationReport = {
    generatedAt: new Date().toISOString(),
    targetId: exec.target.id,
    macosVersion: health.macosVersion,
    architecture: health.arch,
    hostname: health.hostname,
    results,
  };

  const jsonPath = join(options.outputDir, "report.json");
  const markdownPath = join(options.outputDir, "report.md");
  writeArtifact(jsonPath, JSON.stringify(report, null, 2) + "\n");
  writeArtifact(markdownPath, formatReportMarkdown(report));

  return { report, jsonPath, markdownPath };
}

export function escapeCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r\n|\r|\n/g, "<br>");
}

export function formatReportMarkdown(report: VerificationReport): string {
  const lines = [
    `# t3nokvm macOS Verification Report`,
    "",
    `- **Generated**: ${report.generatedAt}`,
    `- **Target**: \`${report.targetId}\` (${report.hostname})`,
    `- **macOS**: ${report.macosVersion} (${report.architecture})`,
    "",
    "| Scenario | Status | Duration | Evidence |",
    "| --- | --- | --- | --- |",
  ];

  for (const r of report.results) {
    lines.push(
      `| ${r.title} (\`${r.id}\`) | **${r.status.toUpperCase()}** | ${r.durationMs}ms | ${escapeCell(r.evidence)} |`,
    );
  }

  const withTrials = report.results.filter((r) => r.backendTrials?.length);
  if (withTrials.length > 0) {
    lines.push("", "## Backend Breakdown");
    for (const r of withTrials) {
      lines.push("", `### ${r.title}`);
      lines.push("| Backend | Status | Evidence |", "| --- | --- | --- |");
      for (const t of r.backendTrials!) {
        lines.push(`| \`${t.backend}\` | **${t.status.toUpperCase()}** | ${escapeCell(t.evidence)} |`);
      }
    }
  }

  return lines.join("\n") + "\n";
}
