import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSecret } from "../src/security/secrets.js";

const dirs: string[] = [];
afterEach(() => {
  delete process.env["T3NOKVM_TEST_SECRET"];
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3nokvm-sec-"));
  dirs.push(dir);
  return dir;
}

describe("Zero-exposure secret broker", () => {
  it("resolves env and file secrets cleanly", () => {
    process.env["T3NOKVM_TEST_SECRET"] = "env-pass-42";
    expect(
      resolveSecret({ source: "env", varName: "T3NOKVM_TEST_SECRET" }, "test"),
    ).toBe("env-pass-42");

    const p = join(makeTempDir(), "pw.txt");
    writeFileSync(p, "file-pass-99\r\n", { mode: 0o600 });
    expect(resolveSecret({ source: "file", path: p }, "test")).toBe("file-pass-99");
  });

  it("fails clearly when secret reference is missing", () => {
    expect(() => resolveSecret(undefined, "login password")).toThrow(/missing secret reference/i);
  });

  it("fails clearly when the env var is unset", () => {
    expect(() =>
      resolveSecret({ source: "env", varName: "T3NOKVM_TEST_SECRET" }, "login password"),
    ).toThrow(/T3NOKVM_TEST_SECRET for login password is not set/);
  });

  it("rejects an empty secret file", () => {
    const p = join(makeTempDir(), "empty.txt");
    writeFileSync(p, "\n", { mode: 0o600 });
    expect(() => resolveSecret({ source: "file", path: p }, "test")).toThrow(/is empty/);
  });

  it("rejects a secret file over 64 KiB", () => {
    const p = join(makeTempDir(), "big.txt");
    writeFileSync(p, "x".repeat(65537), { mode: 0o600 });
    expect(() => resolveSecret({ source: "file", path: p }, "test")).toThrow(/exceeds the 65536 byte limit/);
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked secret file", () => {
    const dir = makeTempDir();
    const real = join(dir, "real.txt");
    writeFileSync(real, "pw", { mode: 0o600 });
    const link = join(dir, "pw.txt");
    symlinkSync(real, link);
    expect(() => resolveSecret({ source: "file", path: link }, "test")).toThrow(
      /symbolic links are not allowed/,
    );
  });

  it.skipIf(process.platform === "win32")("rejects a group or world readable secret file", () => {
    const p = join(makeTempDir(), "pw.txt");
    writeFileSync(p, "pw");
    chmodSync(p, 0o644);
    expect(() => resolveSecret({ source: "file", path: p }, "test")).toThrow(
      /overly permissive mode 0644/,
    );
  });

  it.skipIf(process.platform === "win32")("rejects a FIFO without blocking on open", () => {
    const fifo = join(makeTempDir(), "pw.fifo");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    expect(() => resolveSecret({ source: "file", path: fifo }, "test")).toThrow(
      /not a regular file/,
    );
  });
});
