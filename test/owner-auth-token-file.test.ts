import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyOwnerCliAuthorization } from "../src/cli.js";

const dirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3nokvm-owner-token-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TOKEN = "a".repeat(64);

function authorizeWithFile(ownerAuthTokenFile: string): () => void {
  return () =>
    verifyOwnerCliAuthorization({
      action: "grant",
      stdinIsTTY: false,
      stdoutIsTTY: false,
      env: { T3NOKVM_OWNER_AUTH_TOKEN: TOKEN },
      ownerAuthTokenFile,
      platform: "linux",
      reason: "test",
    });
}

describe.skipIf(process.platform === "win32")("owner auth token file", () => {
  it("accepts an owner-only regular file", () => {
    const file = join(makeTempDir(), "owner-auth.token");
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o400 });
    expect(authorizeWithFile(file)).not.toThrow();
  });

  it("fails closed when the token file is group or world readable", () => {
    const file = join(makeTempDir(), "owner-auth.token");
    writeFileSync(file, `${TOKEN}\n`);
    chmodSync(file, 0o644);
    expect(authorizeWithFile(file)).toThrow(/non-interactive/);
    chmodSync(file, 0o640);
    expect(authorizeWithFile(file)).toThrow(/non-interactive/);
  });

  it("fails closed when the token file is a symlink, even to an owner-only file", () => {
    const dir = makeTempDir();
    const real = join(dir, "real.token");
    writeFileSync(real, `${TOKEN}\n`, { mode: 0o600 });
    const link = join(dir, "owner-auth.token");
    symlinkSync(real, link);
    expect(authorizeWithFile(link)).toThrow(/non-interactive/);
  });
});

describe.skipIf(process.platform === "win32")("install-owner-boundary.sh mode preflight", () => {
  const script = readFileSync(new URL("../scripts/install-owner-boundary.sh", import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );
  const helpers = ["file_mode", "assert_mode_clear_if_present"]
    .map((name) => {
      const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}`, "m").exec(script);
      if (!match) throw new Error(`helper ${name} not found`);
      return match[0];
    })
    .join("\n");

  function check(path: string, forbidden: string): { status: number | null; stderr: string } {
    const res = spawnSync("bash", ["-c", `${helpers}\nassert_mode_clear_if_present "$1" "$2" "fix it"`, "x", path, forbidden], {
      encoding: "utf8",
    });
    return { status: res.status, stderr: res.stderr };
  }

  it("rejects a group/world accessible owner-auth.token and accepts 0400", () => {
    const file = join(makeTempDir(), "owner-auth.token");
    writeFileSync(file, TOKEN);
    chmodSync(file, 0o644);
    const bad = check(file, "077");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/mode 0644/);
    chmodSync(file, 0o400);
    expect(check(file, "077").status).toBe(0);
  });

  it("rejects a group/world writable audit.jsonl and accepts 0644", () => {
    const file = join(makeTempDir(), "audit.jsonl");
    writeFileSync(file, "");
    chmodSync(file, 0o666);
    expect(check(file, "022").status).toBe(1);
    chmodSync(file, 0o644);
    expect(check(file, "022").status).toBe(0);
  });

  it("passes when the file does not exist yet", () => {
    expect(check(join(makeTempDir(), "missing"), "077").status).toBe(0);
  });
});
