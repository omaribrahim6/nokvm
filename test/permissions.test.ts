import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { answerPermissionPrompt, findPermissionButton, parsePermissionLog } from "../src/macos/permissions.js";
import type { DetectedPrompt } from "../src/macos/prompts.js";
import type { RfbClient } from "../src/rfb/client.js";
import type { ExecResult } from "../src/transport/ssh.js";
import { TargetExecutor } from "../src/transport/target.js";
import { comparePermissionReports, runPermissionTest } from "../src/verify/permission-test.js";

const APP = "dev.example.PermApp";
const ok = (stdout: string): ExecResult => ({ stdout, stderr: "", exitCode: 0 });

const asked = (id: string, service: string, app = APP) =>
  `2026-12-23 22:31:53.925 Df tccd[1891:442d] [com.apple.TCC:access] AUTHREQ_PROMPTING: msgID=${id}, service=kTCCService${service}, subject=Sub:{${app}}Resp:{TCCDProcess: identifier=${app}, pid=7319}`;
const result = (id: string, value: number, reason: number) =>
  `2026-12-23 22:31:54.969 Df tccd[1891:442d] [com.apple.TCC:access] AUTHREQ_RESULT: msgID=${id}, authValue=${value}, authReason=${reason}, authVersion=1, desired_auth=0, error=(null),`;

const saved = (service: string, type: string, app = APP) =>
  `2026-12-23 23:24:36.417 Df tccd[1853:3230] [com.apple.TCC:events] Publishing <TCCDEvent: type=${type}, service=kTCCService${service}, identifier_type=Bundle ID, identifier=${app}> to 3 subscribers: {`;
const AUTOMATION_ASKED =
  "2026-12-23 23:24:21.884 Df tccd[1853:2f64] [com.apple.TCC:access] Prompting for access to indirect object Finder by PermApp";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "t3nokvm-permissions-"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("parsePermissionLog", () => {
  it("pairs each request with its answer", () => {
    const log = [
      asked("7319.3", "AddressBook"),
      asked("7319.4", "Microphone"),
      asked("7319.5", "Camera"),
      result("7319.3", 0, 2),
      result("7319.4", 2, 2),
      result("1.1", 2, 4),
    ].join("\n");
    expect(parsePermissionLog(log)).toEqual([
      { id: "7319.3", app: APP, service: "AddressBook", answer: "denied", answeredByUser: true },
      { id: "7319.4", app: APP, service: "Microphone", answer: "allowed", answeredByUser: true },
      { id: "7319.5", app: APP, service: "Camera", answer: null, answeredByUser: false },
    ]);
  });

  it("reads an Automation prompt, whose answer macOS does not log", () => {
    expect(parsePermissionLog(AUTOMATION_ASKED)).toMatchObject([{ app: "", service: "AppleEvents", answer: null }]);
    expect(parsePermissionLog([AUTOMATION_ASKED, saved("AppleEvents", "Create")].join("\n"))).toMatchObject([
      { app: APP, service: "AppleEvents", answer: "unlogged", answeredByUser: true },
    ]);
  });

  it("names a permission only System Settings can allow, and adds nothing for the others", () => {
    const log = [saved("ScreenCapture", "Modify"), asked("7.1", "Camera"), result("7.1", 2, 2), saved("Camera", "Create")];
    expect(parsePermissionLog(log.join("\n"))).toMatchObject([
      { app: APP, service: "ScreenCapture", settingsOnly: true },
      { app: APP, service: "Camera", answer: "allowed" },
    ]);
  });

  it("tells a prompt macOS cancelled from one the user denied", () => {
    const [request] = parsePermissionLog([asked("7.1", "AddressBook"), result("7.1", 0, 13)].join("\n"));
    expect(request).toMatchObject({ answer: "denied", answeredByUser: false });
  });
});

describe("findPermissionButton", () => {
  const prompt = (buttons: DetectedPrompt["buttons"]): DetectedPrompt => ({
    kind: "tcc-consent",
    ownerName: "UserNotificationCenter",
    windowTitle: "",
    pid: 1,
    bounds: { x: 100, y: 200, width: 260, height: 220 },
    buttons,
    requiresElevatedBackend: true,
  });
  const button = (title: string, x: number) => ({ title, x, y: 385, width: 110, height: 28 });

  it("uses the exact buttons in any language, and the window size without them", () => {
    const localized = prompt([button("OK", 291), button("Nicht erlauben", 172)]);
    expect(findPermissionButton(localized, "allow", false)).toEqual({ x: 291, y: 385 });
    expect(findPermissionButton(localized, "deny", false)).toEqual({ x: 172, y: 385 });
    expect(findPermissionButton(prompt([]), "allow", false)).toEqual({ x: 290, y: 390 });
    expect(findPermissionButton(prompt([]), "deny", false)).toEqual({ x: 170, y: 390 });
  });

  it("presses the upper button to allow when the buttons are stacked", () => {
    const stacked = prompt([button("Allow Full Access", 230), { ...button("Don't Allow", 230), y: 420 }]);
    expect(findPermissionButton(stacked, "allow", true)).toEqual({ x: 230, y: 385 });
    expect(findPermissionButton(stacked, "deny", true)).toEqual({ x: 230, y: 420 });
    expect(findPermissionButton(prompt([]), "allow", true)).toEqual({ x: 290, y: 355 });
    expect(findPermissionButton(prompt([]), "deny", true)).toEqual({ x: 170, y: 390 });
  });
});

/** A Mac whose app asks for `services` in turn; `press` decides what a click makes macOS record. */
function fakeMac(services: string[], press: (side: "left" | "right") => [number, number], opts: { crashes?: boolean; cancelled?: boolean; allAtOnce?: boolean; stacked?: string[]; animated?: boolean } = {}) {
  const exec = new TargetExecutor(TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "10.0.0.7" }));
  const scripts: string[] = [];
  let log: string[] = [];
  let open: string | undefined;
  let running = false;
  let launches = 0;
  const window = { number: 1, onScreen: true, ownerName: "UserNotificationCenter", ownerPath: "", windowTitle: "", pid: 1, layer: 0 };
  const bounds = { x: 100, y: 200, width: 260, height: 220 };
  let queue: string[] = [];
  const shown = new Set<string>();
  const isStacked = () => Boolean(open && opts.stacked?.includes(open));
  const next = () => {
    open = queue.shift();
    if (!open) return;
    if (open === "AppleEvents") log.push(AUTOMATION_ASKED);
    else if (open === "ScreenCapture") log.push(saved(open, "Modify"));
    else if (!opts.allAtOnce) log.push(asked(`${launches}.${queue.length}`, open));
    if (opts.cancelled) {
      log.push(result(`${launches}.${queue.length}`, 0, 13));
      open = undefined;
    }
  };
  vi.spyOn(exec, "execShell").mockImplementation(async (script) => {
    scripts.push(script);
    if (script.includes("CFBundleIdentifier")) return ok(`${APP}\n15.8.3\n`);
    if (script.includes("runningApplicationsWithBundleIdentifier")) {
      if (script.endsWith("quit")) running = false;
      return ok(running ? "42" : "");
    }
    if (script.startsWith("open ")) {
      launches += 1;
      running = true;
      log = [];
      queue = [...services];
      if (opts.allAtOnce) log = services.map((s, i) => asked(`${launches}.${services.length - 1 - i}`, s));
      next();
    }
    if (script.includes("log show")) return ok(log.join("\n"));
    if (script.includes("CGWindowListCopyWindowInfo")) {
      const grown = opts.animated && open && !shown.has(open) ? { x: 91, y: 192, width: 278, height: 236 } : bounds;
      if (open) shown.add(open);
      return ok(JSON.stringify(open ? [{ ...window, bounds: grown, ownerName: open === "ScreenCapture" ? "universalAccessAuthWarn" : window.ownerName }] : []));
    }
    return ok("");
  });
  const client = {
    // Dark buttons on a light window. Stacked ones span the middle, others leave a gap there.
    captureRawFrame: async () => {
      const rgba = Buffer.alloc(400 * 450 * 4, 140);
      for (let y = 0; y < 450 && !isStacked(); y++) rgba.fill(164, (y * 400 + 226) * 4, (y * 400 + 234) * 4);
      return { rgba, width: 400, height: 450, displays: [] };
    },
    currentDisplays: async () => [],
    click: async (x: number, y: number) => {
      const [value, reason] = press((isStacked() ? y > 372 : x < 230) ? "left" : "right");
      if (open === "AppleEvents") log.push(saved(open, "Create"));
      else if (open !== "ScreenCapture") log.push(result(`${launches}.${queue.length}`, value, reason));
      if (opts.crashes) running = false;
      next();
    },
  };
  vi.spyOn(exec, "withRfb").mockImplementation((fn) => fn(client as unknown as RfbClient));
  return { exec, scripts };
}

const honest = (side: "left" | "right"): [number, number] => [side === "left" ? 0 : 2, 2];
const options = (out: string) => ({ app: "/Applications/Perm App.app", outputDir: join(dir, out), waitSeconds: 8 });

/** Runs the test on a simulated clock, so its waiting takes no time. */
async function runTest(exec: TargetExecutor, out = "out") {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  let settled = false;
  const outcome = runPermissionTest(exec, options(out)).finally(() => {
    settled = true;
  });
  outcome.catch(() => undefined);
  while (!settled) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((r) => setImmediate(r));
  }
  return outcome;
}

describe("runPermissionTest", () => {
  it("answers every prompt both ways and leaves the app without permissions", async () => {
    const { exec, scripts } = fakeMac(["Microphone", "Camera"], honest);
    const { report, markdownPath } = await runTest(exec);
    expect(report.passed).toBe(true);
    expect(report.runs.map((r) => [r.choice, ...r.permissions.map((p) => `${p.service} ${p.recorded}`)])).toEqual([
      ["deny", "Microphone denied", "Camera denied"],
      ["allow", "Microphone allowed", "Camera allowed"],
    ]);
    expect(report.runs[0]?.permissions[0]?.prompt).toEqual({ process: "UserNotificationCenter", width: 260, height: 220 });
    expect(scripts.at(-1)).toContain(`tccutil reset All '${APP}'`);
    expect(existsSync(join(dir, "out", "deny-1.png"))).toBe(true);
    expect(readFileSync(markdownPath, "utf8")).toContain("| Camera | allowed | pass | [screenshot](allow-2.png) |");
  });

  it("keeps apart several requests that wait at the same time", async () => {
    const { exec } = fakeMac(["Camera", "Calendar", "Photos"], honest, { allAtOnce: true });
    const { report } = await runTest(exec);
    expect(report.passed).toBe(true);
    expect(report.runs[0]?.permissions.map((p) => p.service)).toEqual(["Camera", "Calendar", "Photos"]);
  });

  it("measures a prompt after its opening animation", async () => {
    const { exec } = fakeMac(["AddressBook"], honest, { animated: true });
    const { report } = await runTest(exec);
    expect(report.runs[0]?.permissions[0]?.prompt).toMatchObject({ width: 260, height: 220 });
  });

  it("allows the prompts that have their buttons stacked", async () => {
    const { exec } = fakeMac(["Camera", "Photos", "Calendar"], honest, { allAtOnce: true, stacked: ["Photos", "Calendar"] });
    const { report } = await runTest(exec);
    expect(report.runs[1]?.permissions.map((p) => `${p.service} ${p.recorded}`)).toEqual([
      "Camera allowed",
      "Photos allowed",
      "Calendar allowed",
    ]);
    expect(report.passed).toBe(true);
  });

  it("says what it could not verify, instead of calling it a pass", async () => {
    const { exec } = fakeMac(["AppleEvents", "ScreenCapture"], honest);
    const { report, markdownPath } = await runTest(exec);
    expect(report.runs[1]?.permissions).toMatchObject([
      { service: "AppleEvents", recorded: "unlogged", status: "unverified" },
      { service: "ScreenCapture", recorded: "nothing", status: "manual" },
    ]);
    expect(report.passed).toBe(true);
    expect(readFileSync(markdownPath, "utf8")).toContain("macOS does not log which answer it saved");
  });

  it("fails when macOS records something else than was pressed", async () => {
    const { exec } = fakeMac(["Microphone"], () => [0, 2]);
    const { report } = await runTest(exec);
    expect(report.passed).toBe(false);
    expect(report.runs[1]?.permissions[0]).toMatchObject({ recorded: "denied", status: "fail" });
  });

  it("fails when macOS closes the prompt before it can be answered", async () => {
    const { exec } = fakeMac(["Microphone"], honest, { cancelled: true });
    const { report, markdownPath } = await runTest(exec);
    expect(report.passed).toBe(false);
    expect(readFileSync(markdownPath, "utf8")).toContain("macOS closed the prompt by itself");
  });

  it("fails when the app quits after an answer", async () => {
    const { exec } = fakeMac(["Microphone"], honest, { crashes: true });
    const { report, markdownPath } = await runTest(exec);
    expect(report.passed).toBe(false);
    expect(readFileSync(markdownPath, "utf8")).toContain("it quit or crashed");
  });

  it("opens nothing while another prompt is on screen", async () => {
    const { exec, scripts } = fakeMac(["Microphone"], honest);
    await exec.execShell("open other");
    scripts.length = 0;
    await expect(runTest(exec)).rejects.toThrow(/already open/);
    expect(scripts.some((s) => s.startsWith("open "))).toBe(false);
  });

  it("resets the app even when the test breaks off", async () => {
    const { exec, scripts } = fakeMac(["Microphone"], honest);
    vi.spyOn(exec, "withRfb").mockRejectedValue(new Error("connection lost"));
    await expect(runTest(exec)).rejects.toThrow(/connection lost/);
    expect(scripts.at(-1)).toContain("tccutil reset All");
  });
});

describe("comparePermissionReports", () => {
  it("lists what changed between two reports and ignores the order of the prompts", async () => {
    const before = (await runTest(fakeMac(["Microphone", "Camera"], honest).exec)).report;
    const same = (await runTest(fakeMac(["Camera", "Microphone"], honest).exec, "same")).report;
    expect(comparePermissionReports(before, same)).toEqual([]);

    const after = (await runTest(fakeMac(["Camera", "Photos"], honest).exec, "after")).report;
    after.runs[0]!.permissions[0]!.prompt!.height = 300;
    expect(comparePermissionReports(before, after)).toEqual([
      `Don't Allow, Microphone: was "pass, recorded denied, 260x220 prompt from UserNotificationCenter", now "not asked"`,
      `Don't Allow, Camera: was "pass, recorded denied, 260x220 prompt from UserNotificationCenter", now "pass, recorded denied, 260x300 prompt from UserNotificationCenter"`,
      `Allow, Microphone: was "pass, recorded allowed, 260x220 prompt from UserNotificationCenter", now "not asked"`,
      `Don't Allow, Photos: was "not asked", now "pass, recorded denied, 260x220 prompt from UserNotificationCenter"`,
      `Allow, Photos: was "not asked", now "pass, recorded allowed, 260x220 prompt from UserNotificationCenter"`,
    ]);
  });
});

describe("answerPermissionPrompt", () => {
  it("does not press anything on another app's prompt", async () => {
    const { exec } = fakeMac(["Microphone"], honest);
    await exec.execShell("open x");
    await expect(answerPermissionPrompt(exec, { choice: "allow", app: "com.example.other", since: "x" })).rejects.toThrow(
      /dev\.example\.PermApp is waiting for a permission too/,
    );
    expect(exec.withRfb).not.toHaveBeenCalled();
  });
});
