import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyModeSchema } from "../src/config/schema.js";
import { AuditLogger } from "../src/security/audit.js";
import { ALL_CAPABILITIES, PolicyEngine } from "../src/security/policy.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "t3nokvm-policy-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PolicyEngine and AuditLogger", () => {
  it("enforces owner-approved leases and kill switch", () => {
    const dir = makeTempDir();
    const killFile = join(dir, "KILL");
    const leasesFile = join(dir, "leases.json");
    const policy = new PolicyEngine("owner-approved", killFile, leasesFile);

    expect(policy.evaluate("observe", "mac").allowed).toBe(true);
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(false);

    const lease = policy.grantLease({
      capabilities: ["protected-prompt", "unlock-session"],
      target: "mac",
      durationSeconds: 300,
    });
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(true);
    expect(policy.evaluate("protected-prompt", "mac").leaseId).toBe(lease.id);
    expect(policy.evaluate("filevault", "mac").allowed).toBe(false);

    // Kill switch overrides even active leases and observe!
    policy.engageKillSwitch("test panic");
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(false);
    expect(policy.evaluate("observe", "mac").allowed).toBe(false);

    policy.disengageKillSwitch();
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(true);
  });

  it("allows standard input in standard mode while gating elevated and service capabilities", () => {
    const dir = makeTempDir();
    const policy = new PolicyEngine("standard", join(dir, "KILL"), join(dir, "leases.json"));

    expect(policy.evaluate("observe", "mac").allowed).toBe(true);
    expect(policy.evaluate("input", "mac").allowed).toBe(true);
    expect(policy.evaluate("service-recovery", "mac").allowed).toBe(false);
    expect(policy.evaluate("virtual-display", "mac").allowed).toBe(false);
    expect(policy.evaluate("keychain", "mac").allowed).toBe(false);
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(false);
  });

  it("redacts secret keys and secret values in JSONL audit logs", () => {
    const dir = makeTempDir();
    const logPath = join(dir, "audit.jsonl");
    const audit = new AuditLogger(logPath);

    audit.record(
      {
        actor: "t3-code",
        target: "mac",
        action: "mac_unlock_session",
        capability: "unlock-session",
        decision: "allow",
        metadata: {
          password: "SuperSecretPassword123",
          note: "Tried SuperSecretPassword123 on login",
        },
      },
      ["SuperSecretPassword123"],
    );

    const raw = readFileSync(logPath, "utf8");
    expect(raw).not.toContain("SuperSecretPassword123");
    expect(raw).toContain("[REDACTED]");
  });

  it("signs leases with HMAC-SHA256 when ownerKeyFile is configured and fails closed on tampering or unsigned files", () => {
    const dir = makeTempDir();
    const killFile = join(dir, "KILL");
    const leasesFile = join(dir, "leases.json");
    const keyFile = join(dir, "owner.key");
    writeFileSync(keyFile, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n", {
      mode: 0o600,
    });

    const policy = new PolicyEngine("owner-approved", killFile, leasesFile, {
      ownerKeyFile: keyFile,
    });

    const lease = policy.grantLease({
      capabilities: ["protected-prompt"],
      target: "mac",
      durationSeconds: 300,
    });
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(true);
    expect(policy.evaluate("filevault", "mac").allowed).toBe(false);
    expect(policy.verifyLeasesIntegrity()).toMatchObject({ valid: true, signed: true });

    // Tamper with signed leases.json by escalating capabilities
    const envelope = JSON.parse(readFileSync(leasesFile, "utf8")) as {
      version: number;
      algorithm: string;
      leases: Array<{ capabilities: string[] }>;
      signature: string;
    };
    expect(envelope.algorithm).toBe("hmac-sha256");
    envelope.leases[0]!.capabilities.push("filevault");
    writeFileSync(leasesFile, JSON.stringify(envelope, null, 2));

    expect(policy.listActiveLeases()).toEqual([]);
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(false);
    expect(policy.evaluate("filevault", "mac").allowed).toBe(false);
    expect(policy.verifyLeasesIntegrity().valid).toBe(false);

    // Replace with unsigned raw JSON array: must fail closed!
    writeFileSync(leasesFile, JSON.stringify([lease], null, 2));
    expect(policy.listActiveLeases()).toEqual([]);
    expect(policy.evaluate("protected-prompt", "mac").allowed).toBe(false);
    expect(policy.verifyLeasesIntegrity().valid).toBe(false);
  });

  it("full access needs no lease for any capability, until the kill switch is engaged", () => {
    const dir = makeTempDir();
    const mode = PolicyModeSchema.parse("autonomous-lab");
    const policy = new PolicyEngine(mode, join(dir, "KILL"), join(dir, "leases.json"));
    expect(mode).toBe("full-access");
    expect(ALL_CAPABILITIES.every((cap) => policy.evaluate(cap, "mac").allowed)).toBe(true);
    policy.engageKillSwitch();
    expect(ALL_CAPABILITIES.some((cap) => policy.evaluate(cap, "mac").allowed)).toBe(false);
  });

  it("enforces system kill switch file even when local kill switch is disengaged", () => {
    const dir = makeTempDir();
    const localKill = join(dir, "KILL");
    const systemKill = join(dir, "SYSTEM_KILL");
    const leasesFile = join(dir, "leases.json");
    const policy = new PolicyEngine("full-access", localKill, leasesFile, {
      systemKillSwitchFile: systemKill,
    });

    expect(policy.evaluate("observe", "mac").allowed).toBe(true);

    writeFileSync(systemKill, JSON.stringify({ reason: "root emergency halt" }) + "\n");
    expect(policy.isKilled()).toBe(true);
    expect(policy.isSystemKilled()).toBe(true);
    expect(policy.evaluate("observe", "mac").allowed).toBe(false);
    expect(policy.evaluate("input", "mac").allowed).toBe(false);

    // Local disengage must NOT clear system kill switch
    policy.disengageKillSwitch();
    expect(policy.isKilled()).toBe(true);
    expect(policy.evaluate("observe", "mac").allowed).toBe(false);
  });
});
