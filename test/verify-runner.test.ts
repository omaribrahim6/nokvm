import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { encodeRgbaToPng } from "../src/rfb/png.js";
import type { TargetExecutor } from "../src/transport/target.js";
import {
  formatReportMarkdown,
  runMacVerificationSuite,
  writeArtifact,
} from "../src/verify/runner.js";
import { requiredVerifyCapabilities } from "../src/verify/scenarios.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3nokvm-verify-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("requiredVerifyCapabilities", () => {
  it("always requires protected-prompt and adds per-scenario capabilities", () => {
    expect(requiredVerifyCapabilities(["rfb-capture-and-baseline-ui"], true, true)).toEqual([
      "protected-prompt",
    ]);
    expect(requiredVerifyCapabilities(["virtual-display-headless"], false, false)).toEqual([
      "protected-prompt",
      "virtual-display",
    ]);
    expect(
      requiredVerifyCapabilities(
        [
          "pboard-hang-immunity-and-recovery",
          "keychain-status-unlock-and-hardening",
          "lock-screen-capture-and-unlock",
        ],
        true,
        true,
      ),
    ).toEqual(["protected-prompt", "service-recovery", "keychain", "unlock-session"]);
  });

  it("skips destructive capabilities when not destructive or without a login password", () => {
    const ids = ["pboard-hang-immunity-and-recovery", "lock-screen-capture-and-unlock"];
    expect(requiredVerifyCapabilities(ids, false, true)).toEqual(["protected-prompt"]);
    expect(requiredVerifyCapabilities(ids, true, false)).toEqual([
      "protected-prompt",
      "service-recovery",
    ]);
  });
});

describe("formatReportMarkdown", () => {
  it("keeps multiline and pipe-containing evidence inside one table row", () => {
    const md = formatReportMarkdown({
      generatedAt: "2026-12-20T00:00:00.000Z",
      targetId: "mac",
      macosVersion: "15.7",
      architecture: "arm64",
      hostname: "mac",
      results: [
        {
          id: "rfb-capture-and-baseline-ui",
          title: "Baseline",
          status: "fail",
          durationMs: 5,
          evidence: "Error: boom\n    at a | b\r\n    at c",
          artifacts: [],
        },
      ],
    });
    const row = md.split("\n").find((line) => line.startsWith("| Baseline"));
    expect(row).toBe(
      "| Baseline (`rfb-capture-and-baseline-ui`) | **FAIL** | 5ms | Error: boom<br>    at a \\| b<br>    at c |",
    );
  });

  it("escapes backslashes before pipes so a trailing backslash cannot unescape the pipe, and handles a lone CR", () => {
    const md = formatReportMarkdown({
      generatedAt: "2026-12-20T00:00:00.000Z",
      targetId: "mac",
      macosVersion: "15.7",
      architecture: "arm64",
      hostname: "mac",
      results: [
        {
          id: "rfb-capture-and-baseline-ui",
          title: "Baseline",
          status: "fail",
          durationMs: 5,
          evidence: "C:\\tmp\\| x\ry",
          artifacts: [],
        },
      ],
    });
    const row = md.split("\n").find((line) => line.startsWith("| Baseline"));
    expect(row).toBe(
      "| Baseline (`rfb-capture-and-baseline-ui`) | **FAIL** | 5ms | C:\\\\tmp\\\\\\| x<br>y |",
    );
  });
});

describe.skipIf(process.platform === "win32")("verification output permissions", () => {
  it("creates the output directory 0700 and artifacts 0600", async () => {
    const png = encodeRgbaToPng(new Uint8Array(4).fill(255), 1, 1);
    const exec = {
      target: TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "10.0.0.7" }),
      execShell: async () => ({ stdout: "HOST=mac\nVER=15.7\nARCH=arm64\n", stderr: "", exitCode: 0 }),
      withRfb: async <T>(fn: (client: unknown) => Promise<T>) =>
        fn({ captureFrame: async () => ({ width: 1, height: 1, png, desktopName: "Mac" }) }),
    } as unknown as TargetExecutor;
    const outputDir = join(makeTempDir(), "out");
    const { report, jsonPath } = await runMacVerificationSuite(exec, {
      outputDir,
      scenarioIds: ["rfb-capture-and-baseline-ui"],
    });
    expect(report.results[0]?.status).toBe("pass");
    expect(statSync(outputDir).mode & 0o777).toBe(0o700);
    expect(statSync(jsonPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(outputDir, "01-baseline-rfb.png")).mode & 0o777).toBe(0o600);
  });
});

describe("writeArtifact", () => {
  it("refuses to overwrite an existing file", () => {
    const dir = makeTempDir();
    const path = join(dir, "report.json");
    writeFileSync(path, "original");
    expect(() => writeArtifact(path, "new")).toThrow(/EEXIST/);
    expect(readFileSync(path, "utf8")).toBe("original");
  });

  it.skipIf(process.platform === "win32")("refuses to follow a pre-planted symlink", () => {
    const dir = makeTempDir();
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep me");
    const link = join(dir, "06-lock-screen.png");
    symlinkSync(victim, link);
    expect(() => writeArtifact(link, Buffer.from("png"))).toThrow(/EEXIST/);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });
});

describe("runMacVerificationSuite SecurityAgent scenario", () => {
  it("shows the probe in the desktop session and cleans it up even when a trial is blocked", async () => {
    const scripts: string[] = [];
    const png = encodeRgbaToPng(new Uint8Array(4).fill(255), 1, 1);
    const exec = {
      target: TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "10.0.0.7" }),
      execShell: async (script: string) => {
        scripts.push(script);
        if (script.includes('echo "HOST=')) {
          return {
            stdout: "HOST=mac\nVER=15.7\nARCH=arm64\nHELPER_OK=true\nKARABINER_ACTIVE=false\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (script.includes("inspect-prompts")) {
          return {
            stdout: JSON.stringify({ available: true, hasProtectedPrompt: false, prompts: [] }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      withRfb: async <T>(fn: (client: unknown) => Promise<T>) =>
        fn({ captureFrame: async () => ({ width: 1, height: 1, png, desktopName: "Mac" }) }),
    } as unknown as TargetExecutor;

    const { report } = await runMacVerificationSuite(exec, {
      outputDir: join(makeTempDir(), "out"),
      scenarioIds: ["security-agent-admin-prompt"],
    });

    const trials = report.results[0]?.backendTrials ?? [];
    expect(trials.filter((t) => t.status === "blocked").map((t) => t.backend)).toEqual([
      "cgevent",
      "rfb",
    ]);
    expect(scripts.filter((s) => s.includes('launchctl bootstrap "gui/$(id -u)"'))).toHaveLength(2);
    expect(scripts.filter((s) => s.includes('launchctl bootout "gui/$(id -u)/'))).toHaveLength(2);
  });
});
