import { describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { performBrokeredUnlock } from "../src/macos/backends.js";
import { inspectFocus } from "../src/macos/prompts.js";
import { TargetExecutor } from "../src/transport/target.js";

const SECURITY_AGENT =
  "/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent";
const NOT_TRUSTED = JSON.stringify({ available: false, error: "Accessibility permission is not granted" });

/** Output of the focus script: the helper's JSON, then the owner of secure keyboard input. */
function macWith(options: { helper?: string; exitCode?: number; secureInput?: string[] }) {
  const exec = new TargetExecutor(TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "127.0.0.1" }));
  vi.spyOn(exec, "execShell").mockResolvedValue({
    stdout: [options.helper ?? "", "--- secure-input ---", ...(options.secureInput ?? []), ""].join("\n"),
    stderr: "",
    exitCode: options.exitCode ?? 0,
  });
  return exec;
}

const realPrompt = ["501", SECURITY_AGENT, "com.apple.SecurityAgent", '"pid"=501'];

describe("inspectFocus without Accessibility permission", () => {
  it.each([
    ["the helper lacks permission", { helper: NOT_TRUSTED }],
    ["the helper is not installed", { exitCode: 127 }],
  ])("recognises a focused password field of a real macOS prompt when %s", async (_name, helper) => {
    expect(await inspectFocus(macWith({ ...helper, secureInput: realPrompt }))).toMatchObject({
      available: true,
      isSecureTextField: true,
      ownedByProtectedAuth: true,
      verifiedCodeSignature: true,
      signingIdentifier: "com.apple.SecurityAgent",
    });
  });

  it.each([
    ["no password field has focus", []],
    ["a script shows a fake password box", ["501", "/usr/bin/osascript", "com.apple.osascript", '"pid"=501']],
    ["the identifier belongs to an app outside the system folder", ["501", "/tmp/SecurityAgent", "com.apple.SecurityAgent", '"pid"=501']],
    ["another app is in front of the prompt", [...realPrompt.slice(0, 3), '"pid"=777']],
  ])("stays unavailable, and never types the password, when %s", async (_name, secureInput) => {
    const exec = macWith({ helper: NOT_TRUSTED, secureInput });
    const withRfb = vi.spyOn(exec, "withRfb");
    expect(await inspectFocus(exec)).toMatchObject({ available: false, ownedByProtectedAuth: false });
    await expect(
      performBrokeredUnlock(exec, { inspectHealthFn: async () => ({ screenLocked: false, restoreMachineState: "0" }) }),
    ).rejects.toThrow(/Safety guard/);
    expect(withRfb).not.toHaveBeenCalled();
  });

  it("prefers the helper's answer when it has permission", async () => {
    const helper = JSON.stringify({ available: true, frontmostApp: "TextEdit", isSecureTextField: false });
    expect(await inspectFocus(macWith({ helper, secureInput: realPrompt }))).toMatchObject({
      available: true,
      frontmostApp: "TextEdit",
      ownedByProtectedAuth: false,
    });
  });
});
