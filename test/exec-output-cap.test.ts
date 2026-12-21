import { describe, expect, it, vi } from "vitest";

const { runSshCommand } = vi.hoisted(() => ({
  runSshCommand: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
}));

vi.mock("../src/transport/ssh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/transport/ssh.js")>()),
  runSshCommand,
}));

const { TargetConfigSchema } = await import("../src/config/schema.js");
const { TargetExecutor } = await import("../src/transport/target.js");

describe("TargetExecutor.execShell output cap", () => {
  it("forwards maxOutputBytes to the SSH command runner", async () => {
    const exec = new TargetExecutor(TargetConfigSchema.parse({ id: "mac", mode: "ssh", host: "10.0.0.7" }));
    await exec.execShell("true", { timeoutMs: 1000, maxOutputBytes: 32 * 1024 * 1024 });
    expect(runSshCommand).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mac" }),
      expect.any(String),
      expect.objectContaining({ timeoutMs: 1000, maxOutputBytes: 32 * 1024 * 1024 }),
    );
  });
});
