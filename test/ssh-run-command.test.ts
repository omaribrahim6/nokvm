import { describe, expect, it } from "vitest";
import { runCommand } from "../src/transport/ssh.js";

describe("runCommand output handling", () => {
  it("decodes a multibyte character split across stdout chunks", async () => {
    const script =
      "process.stdout.write(Buffer.from([0xe2, 0x82]));" +
      "setTimeout(() => process.stdout.write(Buffer.from([0xac, 0x0a])), 50);";
    const res = await runCommand(process.execPath, ["-e", script], { timeoutMs: 10_000 });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("\u20ac\n");
  });

  it("rejects and kills the child when output exceeds the byte cap", async () => {
    const script = "process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1000);";
    await expect(
      runCommand(process.execPath, ["-e", script], { timeoutMs: 10_000, maxOutputBytes: 1024 }),
    ).rejects.toThrow(/output exceeded 1024 bytes/);
  });
});
