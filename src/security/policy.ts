import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { PolicyMode } from "../config/schema.js";

export type Capability =
  | "observe"
  | "input"
  | "protected-prompt"
  | "unlock-session"
  | "app-login"
  | "keychain"
  | "filevault"
  | "service-recovery"
  | "virtual-display"
  | "clipboard"
  | "power-cycle";

export const ALL_CAPABILITIES: readonly Capability[] = [
  "observe",
  "input",
  "protected-prompt",
  "unlock-session",
  "app-login",
  "keychain",
  "filevault",
  "service-recovery",
  "virtual-display",
  "clipboard",
  "power-cycle",
] as const;

export const MAX_LEASE_MINUTES = 60;

export const STANDARD_NON_LEASE_CAPABILITIES = new Set<Capability>(["input"]);

const VALID_CAPABILITY_SET = new Set<string>(ALL_CAPABILITIES);

export function isValidCapability(value: string): value is Capability {
  return VALID_CAPABILITY_SET.has(value);
}

/**
 * Validates explicit individual capabilities. Rejects wildcard "all", "*",
 * empty lists, or any unrecognized capability name.
 */
export function parseScopedCapabilities(input: unknown): Capability[] {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed || trimmed === "all" || trimmed === "*") {
      throw new Error(
        `Wildcard "${trimmed || "all"}" is not permitted. Specify explicit capabilities from: ${ALL_CAPABILITIES.join(", ")}`,
      );
    }
    return parseScopedCapabilities(trimmed.split(",").map((s) => s.trim()));
  }

  if (!Array.isArray(input) || input.length === 0) {
    throw new Error(
      `Capabilities must be a non-empty list of explicit capabilities from: ${ALL_CAPABILITIES.join(", ")}`,
    );
  }

  const out: Capability[] = [];
  const seen = new Set<Capability>();
  for (const item of input) {
    if (typeof item !== "string") {
      throw new Error(`Invalid capability value: ${String(item)}`);
    }
    const name = item.trim();
    if (name === "all" || name === "*") {
      throw new Error(
        `Wildcard "${name}" is not permitted. Specify explicit individual capabilities from: ${ALL_CAPABILITIES.join(", ")}`,
      );
    }
    if (!isValidCapability(name)) {
      throw new Error(
        `Unrecognized capability "${name}". Valid capabilities: ${ALL_CAPABILITIES.join(", ")}`,
      );
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }

  return out;
}

export interface CapabilityLease {
  id: string;
  capabilities: Capability[];
  target: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  reason?: string;
}

export interface SignedLeasesEnvelope {
  version: 1 | 2;
  algorithm: "ed25519" | "hmac-sha256";
  leases: CapabilityLease[];
  signature: string;
}

export interface LeasesIntegrityStatus {
  valid: boolean;
  signed: boolean;
  keyConfigured: boolean;
  reason: string;
}

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
  leaseId?: string;
}

export interface PolicyEngineOptions {
  systemKillSwitchFile?: string;
  ownerKeyFile?: string;
  ownerPublicKeyFile?: string;
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`).join(",")}}`;
}

function isPemPrivateKey(raw: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(raw);
}

function isPemPublicKey(raw: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/.test(raw);
}

function assertNotPemHmacSecret(key: string): void {
  if (isPemPublicKey(key) || isPemPrivateKey(key)) {
    throw new Error("PEM public or private keys cannot be used as HMAC secrets.");
  }
}

function signingPayload(
  version: 1 | 2,
  algorithm: "ed25519" | "hmac-sha256",
  leases: CapabilityLease[],
): string {
  if (version === 2) {
    return canonicalizeJson({ version: 2, algorithm, leases });
  }
  return canonicalizeJson(leases);
}

export function computeLeasesEd25519(
  leases: CapabilityLease[],
  privateKeyPem: string,
  version: 1 | 2 = 1,
): string {
  const privateKey = createPrivateKey(privateKeyPem);
  return cryptoSign(
    null,
    Buffer.from(signingPayload(version, "ed25519", leases), "utf8"),
    privateKey,
  ).toString("base64");
}

export function verifyLeasesEd25519(
  leases: CapabilityLease[],
  signatureBase64: string,
  publicKeyPem: string,
  version: 1 | 2 = 1,
): boolean {
  try {
    const publicKey = isPemPrivateKey(publicKeyPem)
      ? createPublicKey(createPrivateKey(publicKeyPem))
      : createPublicKey(publicKeyPem);
    const sig = Buffer.from(signatureBase64, "base64");
    if (sig.length !== 64) return false;
    return cryptoVerify(
      null,
      Buffer.from(signingPayload(version, "ed25519", leases), "utf8"),
      publicKey,
      sig,
    );
  } catch {
    return false;
  }
}

export function computeLeasesHmac(
  leases: CapabilityLease[],
  key: string,
  version: 1 | 2 = 1,
): string {
  assertNotPemHmacSecret(key);
  return createHmac("sha256", key)
    .update(signingPayload(version, "hmac-sha256", leases), "utf8")
    .digest("hex");
}

export function verifyLeasesHmac(
  leases: CapabilityLease[],
  signatureHex: string,
  key: string,
  version: 1 | 2 = 1,
): boolean {
  if (isPemPublicKey(key) || isPemPrivateKey(key)) {
    return false;
  }
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) {
    return false;
  }
  const expected = computeLeasesHmac(leases, key, version);
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signatureHex.toLowerCase(), "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function readOwnerSigningKey(ownerKeyFile: string): string | null {
  try {
    if (!existsSync(ownerKeyFile)) return null;
    const raw = readFileSync(ownerKeyFile, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function isSignedEnvelope(parsed: unknown): parsed is SignedLeasesEnvelope {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  return (
    (obj["version"] === 1 || obj["version"] === 2) &&
    (obj["algorithm"] === "ed25519" || obj["algorithm"] === "hmac-sha256") &&
    Array.isArray(obj["leases"]) &&
    typeof obj["signature"] === "string"
  );
}

function isPathPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    return true;
  }
}

function atomicWriteFile(filePath: string, content: string, mode: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, content, { mode });
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Temp file was never created or already renamed.
    }
    throw err;
  }
}

export class PolicyEngine {
  private readonly systemKillSwitchFile?: string;
  private readonly ownerKeyFile?: string;
  private readonly ownerPublicKeyFile?: string;

  constructor(
    readonly mode: PolicyMode,
    private readonly killSwitchFile: string,
    private readonly leasesFile: string,
    options: PolicyEngineOptions = {},
  ) {
    this.systemKillSwitchFile = options.systemKillSwitchFile;
    this.ownerKeyFile = options.ownerKeyFile;
    this.ownerPublicKeyFile = options.ownerPublicKeyFile;
  }

  isSystemKilled(): boolean {
    return Boolean(this.systemKillSwitchFile && isPathPresent(this.systemKillSwitchFile));
  }

  getActiveKillSwitchPath(): string | null {
    if (this.systemKillSwitchFile && isPathPresent(this.systemKillSwitchFile)) {
      return this.systemKillSwitchFile;
    }
    if (isPathPresent(this.killSwitchFile)) {
      return this.killSwitchFile;
    }
    return null;
  }

  isKilled(): boolean {
    return this.getActiveKillSwitchPath() !== null;
  }

  engageKillSwitch(reason = "Owner engaged kill switch"): void {
    mkdirSync(dirname(this.killSwitchFile), { recursive: true });
    writeFileSync(
      this.killSwitchFile,
      JSON.stringify({ killedAt: new Date().toISOString(), reason }) + "\n",
      { mode: 0o600 },
    );
  }

  disengageKillSwitch(): void {
    try {
      unlinkSync(this.killSwitchFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }

  private readAndVerifyLeases(): {
    integrity: LeasesIntegrityStatus;
    leases: CapabilityLease[];
  } {
    const keyConfigured = Boolean(this.ownerPublicKeyFile || this.ownerKeyFile);
    const fail = (reason: string): { integrity: LeasesIntegrityStatus; leases: CapabilityLease[] } => ({
      integrity: { valid: false, signed: false, keyConfigured, reason },
      leases: [],
    });

    let stat;
    try {
      stat = lstatSync(this.leasesFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          integrity: {
            valid: true,
            signed: false,
            keyConfigured,
            reason: "No leases file present.",
          },
          leases: [],
        };
      }
      return fail(
        `Unable to access leases.json (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (stat.isSymbolicLink()) {
      return fail("leases.json is a symlink (fail-closed).");
    }
    if (!stat.isFile()) {
      return fail("leases.json is not a regular file (fail-closed).");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.leasesFile, "utf8")) as unknown;
    } catch {
      return fail("Failed to parse leases.json (fail-closed).");
    }

    const envelope = isSignedEnvelope(parsed) ? parsed : null;
    const verified = (reason: string, leases: CapabilityLease[]) => ({
      integrity: { valid: true, signed: true, keyConfigured: true, reason },
      leases,
    });

    if (this.ownerPublicKeyFile) {
      const pubKey = readOwnerSigningKey(this.ownerPublicKeyFile);
      if (!pubKey || !isPemPublicKey(pubKey)) {
        return fail(
          `Owner Ed25519 public key is unreadable or invalid at ${this.ownerPublicKeyFile} (fail-closed).`,
        );
      }
      if (!envelope || envelope.algorithm !== "ed25519") {
        return fail(
          "leases.json is not signed with Ed25519 while an owner public key is configured (fail-closed).",
        );
      }
      if (!verifyLeasesEd25519(envelope.leases, envelope.signature, pubKey, envelope.version)) {
        return fail(
          "Ed25519 signature verification failed for leases.json (possible tampering; fail-closed).",
        );
      }
      return verified("Ed25519 signature verified.", envelope.leases);
    }

    if (this.ownerKeyFile) {
      const key = readOwnerSigningKey(this.ownerKeyFile);
      if (!key) {
        return fail(
          `Owner signing key is unreadable or missing at ${this.ownerKeyFile} (fail-closed).`,
        );
      }
      if (isPemPublicKey(key)) {
        return fail(
          "Owner signing key file contains a PEM public key and cannot be used as a signing or HMAC secret (fail-closed).",
        );
      }
      if (isPemPrivateKey(key)) {
        if (
          !envelope ||
          envelope.algorithm !== "ed25519" ||
          !verifyLeasesEd25519(envelope.leases, envelope.signature, key, envelope.version)
        ) {
          return fail(
            "Ed25519 signature verification failed for leases.json (possible tampering; fail-closed).",
          );
        }
        return verified("Ed25519 signature verified.", envelope.leases);
      }
      if (!envelope) {
        return fail(
          "leases.json is unsigned while an owner signing key is configured (fail-closed).",
        );
      }
      if (
        envelope.algorithm !== "hmac-sha256" ||
        !verifyLeasesHmac(envelope.leases, envelope.signature, key, envelope.version)
      ) {
        return fail(
          "HMAC-SHA256 signature verification failed for leases.json (possible tampering; fail-closed).",
        );
      }
      return verified("HMAC-SHA256 signature verified.", envelope.leases);
    }

    if (envelope) {
      return fail(
        "Signed leases.json envelope present but no owner verification key is configured (fail-closed).",
      );
    }
    if (Array.isArray(parsed)) {
      return {
        integrity: {
          valid: true,
          signed: false,
          keyConfigured: false,
          reason: "Unsigned leases file (same-user mode without owner signing key).",
        },
        leases: parsed as CapabilityLease[],
      };
    }
    return fail("Invalid leases.json format.");
  }

  verifyLeasesIntegrity(): LeasesIntegrityStatus {
    return this.readAndVerifyLeases().integrity;
  }

  listActiveLeases(now = new Date()): CapabilityLease[] {
    const { integrity, leases } = this.readAndVerifyLeases();
    if (!integrity.valid) {
      return [];
    }
    const nowMs = now.getTime();
    return leases.filter(
      (l) =>
        l &&
        typeof l.expiresAt === "string" &&
        Array.isArray(l.capabilities) &&
        Date.parse(l.expiresAt) > nowMs,
    );
  }

  private writeLeasesFile(leases: CapabilityLease[]): void {
    if (this.ownerKeyFile || this.ownerPublicKeyFile) {
      if (!this.ownerKeyFile) {
        throw new Error(
          `Cannot write signed leases without owner private key (only public key ${this.ownerPublicKeyFile} is configured).`,
        );
      }
      const key = readOwnerSigningKey(this.ownerKeyFile);
      if (!key) {
        throw new Error(
          `Cannot write signed leases: owner signing key at ${this.ownerKeyFile} is missing or unreadable.`,
        );
      }
      if (isPemPublicKey(key)) {
        throw new Error(
          "Cannot write signed leases: owner key file contains a PEM public key, which cannot be used as an HMAC secret.",
        );
      }
      const envelope: SignedLeasesEnvelope = isPemPrivateKey(key)
        ? {
            version: 2,
            algorithm: "ed25519",
            leases,
            signature: computeLeasesEd25519(leases, key, 2),
          }
        : {
            version: 2,
            algorithm: "hmac-sha256",
            leases,
            signature: computeLeasesHmac(leases, key, 2),
          };
      atomicWriteFile(this.leasesFile, JSON.stringify(envelope, null, 2) + "\n", 0o644);
      return;
    }
    atomicWriteFile(this.leasesFile, JSON.stringify(leases, null, 2) + "\n", 0o600);
  }

  grantLease(input: {
    capabilities: Capability[];
    target: string;
    durationSeconds: number;
    grantedBy?: string;
    reason?: string;
  }): CapabilityLease {
    const { integrity, leases } = this.readAndVerifyLeases();
    if (!integrity.valid) {
      throw new Error(
        `Refusing to grant lease: leases.json failed integrity verification: ${integrity.reason}`,
      );
    }

    const capabilities = parseScopedCapabilities(input.capabilities as unknown);
    const target = typeof input.target === "string" ? input.target.trim() : "";
    if (!target || target === "*") {
      throw new Error(
        `Invalid lease target "${String(input.target)}". Specify a single configured target; wildcard "*" and empty targets are forbidden.`,
      );
    }
    if (
      typeof input.durationSeconds !== "number" ||
      !Number.isFinite(input.durationSeconds) ||
      input.durationSeconds <= 0 ||
      input.durationSeconds > MAX_LEASE_MINUTES * 60
    ) {
      throw new Error(
        `Invalid lease duration ${String(input.durationSeconds)}s. Must be greater than 0 and at most ${MAX_LEASE_MINUTES * 60}s (${MAX_LEASE_MINUTES} minutes).`,
      );
    }

    const now = new Date();
    const nowMs = now.getTime();
    const active = leases.filter(
      (l) => l && typeof l.expiresAt === "string" && Date.parse(l.expiresAt) > nowMs,
    );
    const lease: CapabilityLease = {
      id: `lease_${randomUUID()}`,
      capabilities,
      target,
      grantedBy: input.grantedBy ?? "owner-cli",
      grantedAt: now.toISOString(),
      expiresAt: new Date(nowMs + input.durationSeconds * 1000).toISOString(),
      reason: input.reason,
    };
    active.push(lease);
    this.writeLeasesFile(active);
    return lease;
  }

  revokeAllLeases(): void {
    if (isPathPresent(this.leasesFile)) {
      this.writeLeasesFile([]);
    }
  }

  evaluate(capability: Capability, target: string, now = new Date()): PolicyDecision {
    const activeKillPath = this.getActiveKillSwitchPath();
    if (activeKillPath) {
      const isSystem = activeKillPath === this.systemKillSwitchFile;
      return {
        allowed: false,
        reason: isSystem
          ? `System kill switch is active (${activeKillPath}). Remove it as root/owner to resume.`
          : `Kill switch is active (${activeKillPath}). Run \`t3nokvm unkill\` locally as the owner to resume.`,
      };
    }

    if (capability === "observe") {
      return { allowed: true, reason: "Read-only observation is permitted." };
    }

    if (this.mode === "observe") {
      return {
        allowed: false,
        reason: `Policy mode is "observe" (read-only). Capability "${capability}" requires owner policy upgrade or lease.`,
      };
    }

    if (this.mode === "full-access") {
      return {
        allowed: true,
        reason: 'Policy mode is "full-access" (the owner lets agents act on this Mac without asking).',
      };
    }

    if (this.mode === "standard") {
      if (STANDARD_NON_LEASE_CAPABILITIES.has(capability)) {
        return {
          allowed: true,
          reason: `Standard non-elevated capability "${capability}" allowed.`,
        };
      }
      const lease = this.findMatchingLease(capability, target, now);
      if (lease) {
        return {
          allowed: true,
          reason: `Allowed by active owner lease ${lease.id} (expires ${lease.expiresAt}).`,
          leaseId: lease.id,
        };
      }
      return {
        allowed: false,
        reason: `Capability "${capability}" requires an owner lease in "standard" mode. Run \`t3nokvm grant --target ${target} --cap ${capability} --minutes 15\` on the owner machine.`,
      };
    }

    // "owner-approved" mode: requires an active owner lease for any mutating capability
    const lease = this.findMatchingLease(capability, target, now);
    if (lease) {
      return {
        allowed: true,
        reason: `Allowed by active owner lease ${lease.id} (expires ${lease.expiresAt}).`,
        leaseId: lease.id,
      };
    }
    return {
      allowed: false,
      reason: `Policy mode is "owner-approved". Capability "${capability}" on "${target}" requires an active owner lease. Run \`t3nokvm grant --target ${target} --cap ${capability} --minutes 15\` locally.`,
    };
  }

  private findMatchingLease(
    capability: Capability,
    target: string,
    now: Date,
  ): CapabilityLease | undefined {
    const active = this.listActiveLeases(now);
    return active.find(
      (lease) => lease.target === target && lease.capabilities.includes(capability),
    );
  }
}
