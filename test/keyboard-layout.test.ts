import { describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { performKeyShortcut, performTypeText } from "../src/macos/backends.js";
import type { RfbClient } from "../src/rfb/client.js";
import { TargetExecutor } from "../src/transport/target.js";

/** A Mac whose layout switch prints `replaced`, recording layout changes and input in order. */
function macWithLayout(replaced: string, typing: () => Promise<void> = async () => undefined) {
  const exec = new TargetExecutor(TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "127.0.0.1" }));
  const steps: string[] = [];
  vi.spyOn(exec, "execShell").mockImplementation(async (script) => {
    if (script.includes("IsASCIICapable")) steps.push("select English");
    else if (script.includes("TISSelectInputSource")) steps.push(`restore ${script.split(" ").pop()}`);
    return { stdout: script.includes("IsASCIICapable") ? `${replaced}\n` : "", stderr: "", exitCode: 0 };
  });
  const client = {
    typeText: async (text: string) => {
      steps.push(`type ${text}`);
      await typing();
    },
    pressShortcut: async (shortcut: string) => void steps.push(`press ${shortcut}`),
  } as unknown as RfbClient;
  vi.spyOn(exec, "withRfb").mockImplementation((fn) => fn(client));
  return { exec, steps };
}

const ARABIC = "com.apple.keylayout.Arabic";

describe("Typing on a Mac with a non-English keyboard layout", () => {
  it("types with an English layout and restores the user's", async () => {
    const { exec, steps } = macWithLayout(ARABIC);
    await performTypeText(exec, { text: "ls /tmp", pressEnter: true });
    expect(steps).toEqual(["select English", "type ls /tmp", "press return", `restore '${ARABIC}'`]);
  });

  it("restores the layout when typing fails", async () => {
    const { exec, steps } = macWithLayout(ARABIC, async () => {
      throw new Error("connection lost");
    });
    await expect(performTypeText(exec, { text: "x" })).rejects.toThrow("connection lost");
    expect(steps.at(-1)).toBe(`restore '${ARABIC}'`);
  });

  it("leaves an English layout alone", async () => {
    const { exec, steps } = macWithLayout("");
    await performTypeText(exec, { text: "x" });
    expect(steps).toEqual(["select English", "type x"]);
  });

  it("switches layouts only for shortcuts that need it", async () => {
    const { exec, steps } = macWithLayout(ARABIC);
    await performKeyShortcut(exec, { shortcut: "cmd+c" });
    await performKeyShortcut(exec, { shortcut: "cmd+," });
    expect(steps).toEqual(["press cmd+c", "select English", "press cmd+,", `restore '${ARABIC}'`]);
  });
});
