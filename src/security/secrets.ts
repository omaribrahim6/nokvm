import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import type { SecretRef, TargetConfig } from "../config/schema.js";

const MAX_SECRET_FILE_BYTES = 65536;
const SECRET_LOOKUP_TIMEOUT_MS = 10_000;
const SECRET_LOOKUP_MAX_BUFFER = 65536;
const SECRET_ENV_NAME_PATTERN = /(PASSWORD|PASSWD|TOKEN|SECRET|KEY|AUTH|CREDENTIAL)/i;

function quoteShellPath(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildSanitizedChildEnv(extraStrip: string[] = []): NodeJS.ProcessEnv {
  const explicitStrip = new Set(extraStrip);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (explicitStrip.has(key)) continue;
    if (/^T3NOKVM_/i.test(key) && SECRET_ENV_NAME_PATTERN.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function formatFsError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function readSecretFile(path: string, label: string): string {
  const isWindows = process.platform === "win32";
  if (isWindows) {
    let linkStat;
    try {
      linkStat = lstatSync(path);
    } catch (err) {
      throw new Error(
        `Unable to read secret file ${quoteShellPath(path)} for ${label}: ${formatFsError(err)}`,
      );
    }
    if (linkStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to read secret file ${quoteShellPath(path)} for ${label}: symbolic links are not allowed.`,
      );
    }
  }

  let fd: number | undefined;
  try {
    const flags = isWindows
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    try {
      fd = openSync(path, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new Error(
          `Refusing to read secret file ${quoteShellPath(path)} for ${label}: symbolic links are not allowed.`,
        );
      }
      throw new Error(
        `Unable to open secret file ${quoteShellPath(path)} for ${label}: ${formatFsError(err)}`,
      );
    }

    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(
        `Refusing to read secret file ${quoteShellPath(path)} for ${label}: not a regular file.`,
      );
    }
    if (stat.size > MAX_SECRET_FILE_BYTES) {
      throw new Error(
        `Secret file ${quoteShellPath(path)} for ${label} exceeds the ${MAX_SECRET_FILE_BYTES} byte limit.`,
      );
    }
    if (!isWindows) {
      const mode = stat.mode & 0o777;
      if ((stat.mode & 0o077) !== 0) {
        throw new Error(
          `Secret file ${quoteShellPath(path)} for ${label} has overly permissive mode 0${mode.toString(8)}. Run \`chmod 0600 ${quoteShellPath(path)}\`.`,
        );
      }
    }

    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(8192);
    let total = 0;
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_SECRET_FILE_BYTES) {
        throw new Error(
          `Secret file ${quoteShellPath(path)} for ${label} exceeds the ${MAX_SECRET_FILE_BYTES} byte limit.`,
        );
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }

    const raw = Buffer.concat(chunks, total).toString("utf8");
    const trimmed = raw.replace(/\r?\n$/, "");
    if (!trimmed) {
      throw new Error(`Secret file ${quoteShellPath(path)} for ${label} is empty.`);
    }
    return trimmed;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close; the read already completed or failed.
      }
    }
  }
}

/**
 * Resolves owner-configured secrets strictly inside the trusted local process.
 * Resolved values must NEVER be serialized into MCP tool outputs, error messages,
 * audit logs, or CLI argv arrays.
 */
export function resolveSecret(ref: SecretRef | undefined, label: string): string {
  if (!ref) {
    throw new Error(
      `Missing secret reference for ${label}. Configure it in ~/.config/t3nokvm/config.json (env, file, keychain, or op).`,
    );
  }

  switch (ref.source) {
    case "env": {
      const value = process.env[ref.varName];
      if (!value) {
        throw new Error(
          `Environment variable ${ref.varName} for ${label} is not set.`,
        );
      }
      return value;
    }
    case "file": {
      return readSecretFile(ref.path, label);
    }
    case "keychain": {
      if (process.platform !== "darwin") {
        throw new Error(
          `macOS Keychain secret source is only supported on darwin hosts (requested for ${label}).`,
        );
      }
      const out = execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", ref.service, "-a", ref.account, "-w"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: SECRET_LOOKUP_TIMEOUT_MS,
          maxBuffer: SECRET_LOOKUP_MAX_BUFFER,
          env: buildSanitizedChildEnv(),
        },
      );
      const trimmed = out.replace(/\r?\n$/, "");
      if (!trimmed) {
        throw new Error(`Keychain item for ${label} returned empty value.`);
      }
      return trimmed;
    }
    case "op": {
      if (typeof ref.reference !== "string" || !ref.reference.startsWith("op://")) {
        throw new Error(
          `Invalid 1Password secret reference for ${label}: reference must start with "op://".`,
        );
      }
      if (/[\0\r\n]/.test(ref.reference)) {
        throw new Error(
          `Invalid 1Password secret reference for ${label}: control characters are not allowed.`,
        );
      }
      const out = execFileSync("op", ["read", ref.reference], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: SECRET_LOOKUP_TIMEOUT_MS,
        maxBuffer: SECRET_LOOKUP_MAX_BUFFER,
        env: buildSanitizedChildEnv(),
      });
      const trimmed = out.replace(/\r?\n$/, "");
      if (!trimmed) {
        throw new Error(`1Password CLI reference for ${label} returned empty value.`);
      }
      return trimmed;
    }
  }
}

export function inspectSecretRefWarnings(ref: SecretRef | undefined, label: string): string[] {
  if (!ref) return [];
  const warnings: string[] = [];
  if (ref.source === "env") {
    warnings.push(
      `Security warning (${label}): secret source "env" (${ref.varName}) exposes credentials to child processes and co-located agents sharing the environment. Prefer macOS "keychain", 1Password "op", or a mode 0600 "file" secret ref.`,
    );
  } else if (ref.source === "file" && process.platform !== "win32" && existsSync(ref.path)) {
    try {
      const mode = statSync(ref.path).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        warnings.push(
          `Security warning (${label}): secret file ${quoteShellPath(ref.path)} has overly permissive mode 0${mode.toString(8)}. Run \`chmod 0600 ${quoteShellPath(ref.path)}\`.`,
        );
      }
    } catch {
      // Ignore stat failures in advisory warning check
    }
  }
  return warnings;
}

export function inspectTargetSecretWarnings(target: TargetConfig): string[] {
  return [
    ...inspectSecretRefWarnings(target.loginPasswordRef, `${target.id}.loginPasswordRef`),
    ...inspectSecretRefWarnings(target.rfbPasswordRef, `${target.id}.rfbPasswordRef`),
    ...Object.entries(target.appLogins).flatMap(([name, login]) =>
      inspectSecretRefWarnings(login.passwordRef, `${target.id}.appLogins.${name}`),
    ),
    ...inspectSecretRefWarnings(
      target.powerPlug?.authTokenRef,
      `${target.id}.powerPlug.authTokenRef`,
    ),
  ];
}
