import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  SystemPolicyConfigSchema,
  T3NoKVMConfigSchema,
  type PolicyMode,
  type SystemPolicyConfig,
  type T3NoKVMConfig,
  type TargetConfig,
} from "./schema.js";

export const SYSTEM_STATE_DIR = "/var/db/t3nokvm";
export const SYSTEM_POLICY_PATH = "/var/db/t3nokvm/policy.json";
const DEFAULT_OWNER_AUTH_TOKEN_PATH = "/var/db/t3nokvm/owner-auth.token";

export function getConfigDir(): string {
  if (process.env["T3NOKVM_CONFIG_DIR"]) {
    return process.env["T3NOKVM_CONFIG_DIR"];
  }
  return join(homedir(), ".config", "t3nokvm");
}

export function getStateDir(): string {
  if (loadSystemPolicy()) {
    return SYSTEM_STATE_DIR;
  }
  if (process.env["T3NOKVM_STATE_DIR"]) {
    return process.env["T3NOKVM_STATE_DIR"];
  }
  if (process.platform !== "win32" && existsSync(SYSTEM_STATE_DIR)) {
    return SYSTEM_STATE_DIR;
  }
  return getConfigDir();
}

export function getConfigPath(): string {
  return join(getConfigDir(), "config.json");
}

export function getKillSwitchPath(config?: T3NoKVMConfig): string {
  return config?.killSwitchFile ?? join(getConfigDir(), "KILL");
}

export function getSystemKillSwitchPath(config?: T3NoKVMConfig): string | undefined {
  const systemPolicy = loadSystemPolicy();
  if (systemPolicy) {
    return systemPolicy.systemKillSwitchFile ?? join(SYSTEM_STATE_DIR, "KILL");
  }
  if (config?.systemKillSwitchFile) {
    return config.systemKillSwitchFile;
  }
  if (process.env["T3NOKVM_SYSTEM_KILL_FILE"]) {
    return process.env["T3NOKVM_SYSTEM_KILL_FILE"];
  }
  if (process.platform !== "win32") {
    return join(SYSTEM_STATE_DIR, "KILL");
  }
  return undefined;
}

export function getOwnerKeyPath(config?: T3NoKVMConfig): string | undefined {
  const systemPolicy = loadSystemPolicy();
  if (systemPolicy) {
    if (systemPolicy.ownerKeyFile) {
      return systemPolicy.ownerKeyFile;
    }
    if (process.platform !== "win32") {
      const defaultKey = join(SYSTEM_STATE_DIR, "owner.key");
      if (existsSync(defaultKey)) {
        return defaultKey;
      }
    }
    return undefined;
  }
  if (config?.ownerKeyFile) {
    return config.ownerKeyFile;
  }
  if (process.env["T3NOKVM_OWNER_KEY_FILE"]) {
    return process.env["T3NOKVM_OWNER_KEY_FILE"];
  }
  if (process.platform !== "win32") {
    const defaultKey = join(SYSTEM_STATE_DIR, "owner.key");
    if (existsSync(defaultKey)) {
      return defaultKey;
    }
  }
  return undefined;
}

export function getOwnerPublicKeyPath(config?: T3NoKVMConfig): string | undefined {
  const systemPolicy = loadSystemPolicy();
  if (systemPolicy) {
    if (systemPolicy.ownerPublicKeyFile) {
      return systemPolicy.ownerPublicKeyFile;
    }
    if (process.platform !== "win32") {
      const defaultPub = join(SYSTEM_STATE_DIR, "owner.pub");
      if (existsSync(defaultPub)) {
        return defaultPub;
      }
    }
    return undefined;
  }
  if (config?.ownerPublicKeyFile) {
    return config.ownerPublicKeyFile;
  }
  if (process.env["T3NOKVM_OWNER_PUBLIC_KEY_FILE"]) {
    return process.env["T3NOKVM_OWNER_PUBLIC_KEY_FILE"];
  }
  if (process.platform !== "win32") {
    const defaultPub = join(SYSTEM_STATE_DIR, "owner.pub");
    if (existsSync(defaultPub)) {
      return defaultPub;
    }
  }
  return undefined;
}

export function getOwnerAuthTokenPath(config?: T3NoKVMConfig): string | undefined {
  const systemPolicy = loadSystemPolicy();
  if (systemPolicy) {
    if (systemPolicy.ownerAuthTokenFile) {
      return systemPolicy.ownerAuthTokenFile;
    }
    if (process.platform !== "win32" && existsSync(DEFAULT_OWNER_AUTH_TOKEN_PATH)) {
      return DEFAULT_OWNER_AUTH_TOKEN_PATH;
    }
    return undefined;
  }
  if (config?.ownerAuthTokenFile) {
    return config.ownerAuthTokenFile;
  }
  if (process.env["T3NOKVM_OWNER_AUTH_TOKEN_FILE"]) {
    return process.env["T3NOKVM_OWNER_AUTH_TOKEN_FILE"];
  }
  if (process.platform !== "win32" && existsSync(DEFAULT_OWNER_AUTH_TOKEN_PATH)) {
    return DEFAULT_OWNER_AUTH_TOKEN_PATH;
  }
  return undefined;
}

export function getAuditLogPath(config?: T3NoKVMConfig): string {
  const systemPolicy = loadSystemPolicy();
  if (systemPolicy) {
    return systemPolicy.auditLogFile ?? join(SYSTEM_STATE_DIR, "audit.jsonl");
  }
  return config?.auditLogFile ?? join(getConfigDir(), "audit.jsonl");
}

export function getLeasesPath(config?: T3NoKVMConfig): string {
  const systemPolicy = loadSystemPolicy();
  if (systemPolicy) {
    return systemPolicy.leasesFile ?? join(SYSTEM_STATE_DIR, "leases.json");
  }
  return config?.leasesFile ?? join(getStateDir(), "leases.json");
}

export function loadSystemPolicy(policyPath?: string): SystemPolicyConfig | null {
  const isDefaultPath = policyPath === undefined;
  const path = policyPath ?? SYSTEM_POLICY_PATH;

  let text: string;
  if (process.platform !== "win32") {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return null;
      }
      if (code === "ELOOP") {
        throw new Error(`Refusing to load system policy: ${path} is a symlink.`);
      }
      throw new Error(
        `Refusing to load system policy at ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error(`Refusing to load system policy: ${path} is not a regular file.`);
      }
      if ((stat.mode & 0o022) !== 0) {
        throw new Error(
          `Refusing to load system policy: ${path} is group or world writable (mode ${(stat.mode & 0o777).toString(8)}).`,
        );
      }
      if (isDefaultPath && stat.uid !== 0) {
        throw new Error(
          `Refusing to load system policy: ${path} is not owned by root (uid ${stat.uid}).`,
        );
      }
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } else if (!existsSync(path)) {
    return null;
  } else {
    text = readFileSync(path, "utf8");
  }

  try {
    const raw = JSON.parse(text) as unknown;
    return SystemPolicyConfigSchema.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse system policy at ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function loadConfig(): T3NoKVMConfig {
  const path = getConfigPath();
  const base = existsSync(path)
    ? T3NoKVMConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")) as unknown)
    : T3NoKVMConfigSchema.parse({});

  const systemPolicy = loadSystemPolicy();
  return systemPolicy ? applySystemPolicy(base, systemPolicy) : base;
}

/** The root-owned policy wins over the user's config, including any mode set for a single Mac. */
export function applySystemPolicy(
  base: T3NoKVMConfig,
  systemPolicy: SystemPolicyConfig,
): T3NoKVMConfig {
  return T3NoKVMConfigSchema.parse({
    ...base,
    targets: Object.fromEntries(
      Object.entries(base.targets).map(([id, target]) => [id, { ...target, policyMode: undefined }]),
    ),
    policyMode: systemPolicy.policyMode,
    leasesFile: systemPolicy.leasesFile,
    ownerKeyFile: systemPolicy.ownerKeyFile,
    ownerPublicKeyFile: systemPolicy.ownerPublicKeyFile,
    ownerAuthTokenFile: systemPolicy.ownerAuthTokenFile,
    systemKillSwitchFile: systemPolicy.systemKillSwitchFile,
    auditLogFile: systemPolicy.auditLogFile,
  });
}

export function saveConfig(config: T3NoKVMConfig): void {
  const path = getConfigPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });

  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write config through symlink: ${path}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing to write config to non-regular file: ${path}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const validated = T3NoKVMConfigSchema.parse(config);
  const tempPath = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, JSON.stringify(validated, null, 2) + "\n", {
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      chmodSync(tempPath, 0o600);
    }
    renameSync(tempPath, path);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Temp file was never created or already renamed.
    }
    throw err;
  }
}

export function policyModeFor(config: T3NoKVMConfig, targetId: string): PolicyMode {
  return config.targets[targetId]?.policyMode ?? config.policyMode;
}

export function resolveTarget(config: T3NoKVMConfig, targetId?: string): TargetConfig {
  const id = targetId ?? config.defaultTarget;
  const target = config.targets[id];
  if (!target) {
    const known = Object.keys(config.targets).join(", ") || "(none)";
    throw new Error(`Unknown target "${id}". Configured targets: ${known}`);
  }
  return target;
}
