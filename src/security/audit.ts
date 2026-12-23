import { appendFileSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface AuditEvent {
  timestamp: string;
  actor: string;
  target: string;
  action: string;
  capability: string;
  decision: "allow" | "deny" | "error";
  reason?: string;
  backend?: string;
  metadata?: Record<string, unknown>;
}

const SENSITIVE_KEY_PATTERN = /(pass(word|phrase)?|secret|token|credential|auth|key|cookie|otp|session)/i;

function collectSecrets(knownSecrets: string[] = [], extraSecrets: string[] = []): string[] {
  const combined = [...knownSecrets, ...extraSecrets].filter(
    (secret) => typeof secret === "string" && secret.length >= 3,
  );
  return Array.from(new Set(combined));
}

function sanitizeString(value: string, secrets: string[]): string {
  let out = value.replace(/[\r\n]+/g, "");
  for (const secret of secrets) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function redactValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") {
    return sanitizeString(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
        continue;
      }
      out[k] = redactValue(v, secrets);
    }
    return out;
  }
  return value;
}

export function redactMetadata(
  input: Record<string, unknown> | undefined,
  knownSecrets: string[] = [],
  extraSecrets: string[] = [],
): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const secrets = collectSecrets(knownSecrets, extraSecrets);
  return redactValue(input, secrets) as Record<string, unknown>;
}

export class AuditLogger {
  constructor(private readonly filePath: string) {}

  /** Logs which program's administrator prompt was answered, when macOS named it. */
  recordPromptRequester(actor: string, target: string, requestedBy: string | undefined): void {
    if (!requestedBy) return;
    this.record({
      actor,
      target,
      action: "answered_admin_prompt",
      capability: "unlock-session",
      decision: "allow",
      reason: `The prompt was opened by ${requestedBy}`,
      metadata: { requestedBy },
    });
  }

  record(
    event: Omit<AuditEvent, "timestamp">,
    knownSecrets: string[] = [],
    extraSecrets: string[] = [],
  ): AuditEvent {
    const secrets = collectSecrets(knownSecrets, extraSecrets);
    const entry: AuditEvent = {
      timestamp: new Date().toISOString(),
      actor: sanitizeString(event.actor, secrets),
      target: sanitizeString(event.target, secrets),
      action: sanitizeString(event.action, secrets),
      capability: sanitizeString(event.capability, secrets),
      decision: event.decision,
      reason: event.reason === undefined ? undefined : sanitizeString(event.reason, secrets),
      backend: event.backend === undefined ? undefined : sanitizeString(event.backend, secrets),
      metadata: redactMetadata(event.metadata, knownSecrets, extraSecrets),
    };

    mkdirSync(dirname(this.filePath), { recursive: true });
    try {
      const stat = lstatSync(this.filePath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to append audit log through symlink: ${this.filePath}`);
      }
      if (!stat.isFile()) {
        throw new Error(`Refusing to append audit log to non-regular file: ${this.filePath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    appendFileSync(this.filePath, JSON.stringify(entry) + "\n", {
      mode: 0o600,
    });
    return entry;
  }
}
