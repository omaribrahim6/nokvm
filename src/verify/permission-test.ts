import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { captureScreenshot } from "../macos/backends.js";
import {
  answerPermissionPrompt,
  closeSettingsPrompt,
  findPermissionPrompt,
  macTime,
  readPermissionRequests,
  SETTINGS_PROMPT,
  type PermissionChoice,
  type RecordedAnswer,
} from "../macos/permissions.js";
import { shellQuote, type TargetExecutor } from "../transport/target.js";
import { escapeCell, writeArtifact } from "./runner.js";

export interface PermissionResult {
  service: string;
  /** "nothing" for a permission that only System Settings can allow, or that macOS did not wait for. */
  recorded: RecordedAnswer | "nothing";
  /**
   * "no-prompt" when macOS closed the prompt by itself before it could be answered. "unverified" for
   * Automation, where macOS logs that the prompt was answered but not how.
   */
  status: "pass" | "fail" | "manual" | "no-prompt" | "unverified";
  screenshot?: string;
  /** Which macOS process showed the prompt, and its size in points. */
  prompt?: { process: string; width: number; height: number };
}

export interface PermissionRun {
  choice: PermissionChoice;
  permissions: PermissionResult[];
  appStillRunning: boolean;
  /** How the app looked after the last answer. */
  screenshot: string;
}

export interface PermissionTestReport {
  generatedAt: string;
  targetId: string;
  macosVersion: string;
  app: string;
  bundleId: string;
  passed: boolean;
  runs: PermissionRun[];
}

export const PERMISSION_TEST_WAIT_SECONDS = 8;

const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

const RUNNING_APP_JXA = `
ObjC.import("AppKit");
function run([id, action]) {
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(id).js;
  if (action === "quit") apps.forEach((app) => app.forceTerminate);
  return apps.map((app) => app.processIdentifier).join(" ");
}`;

async function run(exec: TargetExecutor, script: string, failure: string, timeoutMs = 15_000): Promise<string> {
  const res = await exec.execShell(script, { timeoutMs });
  if (res.exitCode !== 0) {
    throw new Error(`${failure}: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`);
  }
  return res.stdout.trim();
}

function runningPids(exec: TargetExecutor, bundleId: string, action: "list" | "quit" = "list"): Promise<string> {
  return run(
    exec,
    `/usr/bin/osascript -l JavaScript -e ${shellQuote(RUNNING_APP_JXA)} ${shellQuote(bundleId)} ${action}`,
    `Could not check whether ${bundleId} is running`,
  );
}

/** Forgets every permission of the app, so macOS asks again. */
async function resetPermissions(exec: TargetExecutor, bundleId: string): Promise<void> {
  await run(exec, `tccutil reset All ${shellQuote(bundleId)}`, `Could not reset the permissions of ${bundleId}`);
}

async function saveScreenshot(exec: TargetExecutor, dir: string, name: string): Promise<string> {
  const { pngBase64 } = await captureScreenshot(exec, false, true);
  writeArtifact(join(dir, name), Buffer.from(pngBase64, "base64"));
  return name;
}

async function runChoice(
  exec: TargetExecutor,
  app: { path: string; bundleId: string },
  choice: PermissionChoice,
  opts: { outputDir: string; waitMs: number },
): Promise<PermissionRun> {
  await runningPids(exec, app.bundleId, "quit");
  if (await findPermissionPrompt(exec)) {
    throw new Error("Another permission prompt is already open on the Mac. Answer it first, then run the test again.");
  }
  await resetPermissions(exec, app.bundleId);
  const since = await macTime(exec);
  await run(exec, `open ${shellQuote(app.path)}`, `Could not open ${app.path}`);

  const permissions: PermissionResult[] = [];
  let deadline = Date.now() + opts.waitMs;
  while (Date.now() < deadline) {
    const found = await findPermissionPrompt(exec);
    if (found) {
      const prompt = { process: found.ownerName, width: found.bounds.width, height: found.bounds.height };
      const screenshot = await saveScreenshot(exec, opts.outputDir, `${choice}-${permissions.length + 1}.png`);
      deadline = Date.now() + opts.waitMs;
      if (found.ownerName === SETTINGS_PROMPT) {
        await closeSettingsPrompt(exec, found);
        const request = (await readPermissionRequests(exec, since)).find(
          (r) => r.settingsOnly && r.app === app.bundleId && !permissions.some((p) => p.service === r.service),
        );
        permissions.push({ service: request?.service ?? "See screenshot", recorded: "nothing", status: "manual", screenshot, prompt });
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      const { service, recorded } = await answerPermissionPrompt(exec, { choice, app: app.bundleId, since });
      const matches = choice === "deny" ? recorded === "denied" : recorded !== "denied";
      const status = recorded === "unlogged" ? "unverified" : matches ? "pass" : "fail";
      permissions.push({ service, recorded, status, screenshot, prompt });
      deadline = Date.now() + opts.waitMs;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const answered = new Set(permissions.map((p) => p.service));
  for (const request of await readPermissionRequests(exec, since)) {
    if (request.settingsOnly || answered.has(request.service)) continue;
    if (request.app && request.app !== app.bundleId) continue;
    answered.add(request.service);
    permissions.push({ service: request.service, recorded: "nothing", status: "no-prompt" });
  }
  return {
    choice,
    permissions,
    appStillRunning: (await runningPids(exec, app.bundleId)) !== "",
    screenshot: await saveScreenshot(exec, opts.outputDir, `${choice}-end.png`),
  };
}

/**
 * Opens an app twice with all its permissions reset, presses Don't Allow on every prompt the first
 * time and Allow the second time, and compares what macOS recorded with what was pressed.
 */
export async function runPermissionTest(
  exec: TargetExecutor,
  opts: { app: string; outputDir: string; waitSeconds?: number },
): Promise<{ report: PermissionTestReport; jsonPath: string; markdownPath: string }> {
  if (!opts.app.startsWith("/")) {
    throw new Error(`Pass the full path of the app on the Mac, such as /Applications/Example.app. Got "${opts.app}".`);
  }
  const path = shellQuote(opts.app);
  const info = await run(
    exec,
    `[ -d ${path} ] || { echo "no app at that path on the Mac" >&2; exit 1; }; plutil -extract CFBundleIdentifier raw -o - ${path}/Contents/Info.plist && ${LSREGISTER} -f ${path} && sw_vers -productVersion`,
    `Could not read ${opts.app}`,
  );
  const [bundleId = "", macosVersion = ""] = info.split(/\r?\n/);
  const app = { path: opts.app, bundleId };
  mkdirSync(opts.outputDir, { recursive: true, mode: 0o700 });

  const runs: PermissionRun[] = [];
  try {
    for (const choice of ["deny", "allow"] as const) {
      runs.push(await runChoice(exec, app, choice, { outputDir: opts.outputDir, waitMs: (opts.waitSeconds ?? PERMISSION_TEST_WAIT_SECONDS) * 1000 }));
    }
  } finally {
    await runningPids(exec, bundleId, "quit").catch(() => undefined);
    await resetPermissions(exec, bundleId).catch(() => undefined);
  }

  const report: PermissionTestReport = {
    generatedAt: new Date().toISOString(),
    targetId: exec.target.id,
    macosVersion,
    app: opts.app,
    bundleId,
    passed: runs.every((r) => r.appStillRunning && r.permissions.every((p) => p.status !== "fail" && p.status !== "no-prompt")),
    runs,
  };
  const jsonPath = join(opts.outputDir, "report.json");
  const markdownPath = join(opts.outputDir, "report.md");
  writeArtifact(jsonPath, JSON.stringify(report, null, 2) + "\n");
  writeArtifact(markdownPath, formatPermissionReport(report));
  return { report, jsonPath, markdownPath };
}

const CHOICE_TEXT: Record<PermissionChoice, string> = { allow: "Allow", deny: "Don't Allow" };

/** Lists what an app's prompts do differently than in an earlier report. The order is ignored. */
export function comparePermissionReports(before: PermissionTestReport, after: PermissionTestReport): string[] {
  const describe = (report: PermissionTestReport): Map<string, string> => {
    const facts = new Map<string, string>();
    for (const run of report.runs) {
      const choice = CHOICE_TEXT[run.choice];
      facts.set(`${choice}, app afterwards`, run.appStillRunning ? "still running" : "not running");
      for (const { service, recorded, status, prompt } of run.permissions) {
        const window = prompt ? `, ${prompt.width}x${prompt.height} prompt from ${prompt.process}` : "";
        facts.set(`${choice}, ${service}`, `${status}, recorded ${recorded}${window}`);
      }
    }
    return facts;
  };
  const [old, now] = [describe(before), describe(after)];
  return [...new Set([...old.keys(), ...now.keys()])]
    .filter((key) => old.get(key) !== now.get(key))
    .map((key) => `${key}: was "${old.get(key) ?? "not asked"}", now "${now.get(key) ?? "not asked"}"`);
}

const RESULT_TEXT: Record<PermissionResult["status"], string> = {
  pass: "pass",
  fail: "**fail**",
  manual: "only System Settings can allow it",
  "no-prompt": "**fail**, macOS closed the prompt by itself",
  unverified: "pressed, but macOS does not log which answer it saved",
};

export function formatPermissionReport(report: PermissionTestReport): string {
  const lines = [
    `# Permission test: ${report.bundleId}`,
    "",
    `- **Result**: ${report.passed ? "passed" : "failed"}`,
    `- **App**: \`${report.app}\``,
    `- **macOS**: ${report.macosVersion} on \`${report.targetId}\``,
    `- **Generated**: ${report.generatedAt}`,
  ];
  for (const r of report.runs) {
    lines.push("", `## ${CHOICE_TEXT[r.choice]}`, "");
    if (r.permissions.length === 0) lines.push("The app asked for no permission.");
    else lines.push("| Permission | macOS recorded | Result | Prompt |", "| --- | --- | --- | --- |");
    for (const p of r.permissions) {
      lines.push(
        `| ${escapeCell(p.service)} | ${p.recorded} | ${RESULT_TEXT[p.status]} | ${p.screenshot ? `[screenshot](${p.screenshot})` : ""} |`,
      );
    }
    lines.push("", `App afterwards: ${r.appStillRunning ? "still running" : "**not running, it quit or crashed**"} ([screenshot](${r.screenshot}))`);
  }
  return lines.join("\n") + "\n";
}
