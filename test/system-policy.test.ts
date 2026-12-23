import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SystemPolicyConfigSchema, T3NoKVMConfigSchema } from "../src/config/schema.js";
import { applySystemPolicy, loadSystemPolicy, policyModeFor } from "../src/config/store.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3nokvm-syspolicy-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const POLICY = JSON.stringify({ version: 1, policyMode: "observe" });

it("does not let a mode set for one Mac loosen the root-owned policy", () => {
  const config = T3NoKVMConfigSchema.parse({
    policyMode: "full-access",
    targets: { mini: { id: "mini", policyMode: "full-access" } },
  });
  expect(policyModeFor(config, "mini")).toBe("full-access");
  const pinned = applySystemPolicy(config, SystemPolicyConfigSchema.parse({ policyMode: "owner-approved" }));
  expect(policyModeFor(pinned, "mini")).toBe("owner-approved");
});

describe.skipIf(process.platform === "win32")("loadSystemPolicy (POSIX)", () => {
  it("loads a regular non-writable policy file", () => {
    const path = join(makeTempDir(), "policy.json");
    writeFileSync(path, POLICY);
    chmodSync(path, 0o644);
    expect(loadSystemPolicy(path)?.policyMode).toBe("observe");
  });

  it("returns null when the policy file is absent", () => {
    expect(loadSystemPolicy(join(makeTempDir(), "missing.json"))).toBeNull();
  });

  it("refuses a symlinked policy file", () => {
    const dir = makeTempDir();
    const real = join(dir, "real.json");
    writeFileSync(real, POLICY);
    chmodSync(real, 0o644);
    const link = join(dir, "policy.json");
    symlinkSync(real, link);
    expect(() => loadSystemPolicy(link)).toThrow(/is a symlink/);
  });

  it("refuses a group or world writable policy file", () => {
    const path = join(makeTempDir(), "policy.json");
    writeFileSync(path, POLICY);
    chmodSync(path, 0o666);
    expect(() => loadSystemPolicy(path)).toThrow(/group or world writable/);
  });
});
