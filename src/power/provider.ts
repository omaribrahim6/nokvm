import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isIPv6 } from "node:net";
import { dirname, join } from "node:path";
import { getStateDir } from "../config/store.js";
import type { PowerPlugConfig } from "../config/schema.js";
import { resolveSecret } from "../security/secrets.js";

export interface PowerCycleResult {
  provider: string;
  ok: boolean;
  message: string;
  cooldownUntil: string;
}

const lastCycleByTarget = new Map<string, number>();
const inFlightCycles = new Set<string>();
const COOLDOWN_FILE_NAME = "power-cooldowns.json";
const MAX_COOLDOWN_SECONDS = 3600;
const REQUEST_TIMEOUT_MS = 5000;
const HOME_ASSISTANT_ENTITY_ID_PATTERN = /^[a-z_][a-z0-9_]*\.[a-z0-9_]+$/;

function validatePlugUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid power plug URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Power plug URL must use http: or https:.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Power plug URL must not embed credentials.");
  }
  const rawHostname = parsed.hostname.toLowerCase();
  const unbracketed =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;
  const host = unbracketed.replace(/\.$/, "");
  const embeddedIpv4 = decodeEmbeddedIpv4(host);
  if (isBlockedPlugHost(host) || (embeddedIpv4 !== null && isBlockedPlugHost(embeddedIpv4))) {
    throw new Error(`Power plug URL host "${host}" is blocked.`);
  }
  return parsed;
}

function isBlockedPlugHost(host: string): boolean {
  return (
    host === "metadata.google.internal" ||
    host.startsWith("169.254.") ||
    isIpv6LinkLocal(host) ||
    host === "0.0.0.0" ||
    host === "::"
  );
}

/** fe80::/10, i.e. first hextet fe80 through febf. */
function isIpv6LinkLocal(host: string): boolean {
  if (!isIPv6(host)) return false;
  const firstHextet = host.split(":")[0];
  if (!firstHextet) return false;
  return (Number.parseInt(firstHextet, 16) & 0xffc0) === 0xfe80;
}

/** Decodes IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) IPv6 hosts, as WHATWG URL normalizes them to hex. */
function decodeEmbeddedIpv4(host: string): string | null {
  const match = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!match) return null;
  const high = Number.parseInt(match[1]!, 16);
  const low = Number.parseInt(match[2]!, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function cooldownFilePath(): string {
  return join(getStateDir(), COOLDOWN_FILE_NAME);
}

function loadCooldownState(): Record<string, number> {
  try {
    const parsed = JSON.parse(readFileSync(cooldownFilePath(), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const state: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        state[key] = value;
      }
    }
    return state;
  } catch {
    return {};
  }
}

function persistCooldownState(state: Record<string, number>): void {
  const path = cooldownFilePath();
  const serialized = JSON.stringify(state);
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmpPath, serialized, { mode: 0o600 });
    renameSync(tmpPath, path);
  } catch {
    try {
      writeFileSync(path, serialized, { mode: 0o600 });
    } catch {
      // Cooldown persistence is best-effort; in-memory cooldown still applies.
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Temp file may not have been created.
    }
  }
}

function recordCooldown(key: string, timestamp: number): void {
  lastCycleByTarget.set(key, timestamp);
  const state = loadCooldownState();
  const cutoff = timestamp - 24 * 60 * 60 * 1000;
  for (const [existingKey, value] of Object.entries(state)) {
    if (value < cutoff) delete state[existingKey];
  }
  state[key] = timestamp;
  persistCooldownState(state);
}

async function discardResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Body may already be closed.
  }
}

/**
 * Optional hardware-free-KVM smart-plug power cycle adapters (Shelly Gen2, Tasmota,
 * Home Assistant, Generic HTTP). Uses device-side auto-return timers where available
 * so the Mac powers back on even if the controlling host disconnects mid-cycle.
 * Note: Cannot force-reboot a battery-powered MacBook while its battery is charged;
 * intended for AC-powered Mac mini / Mac Studio / Mac Pro hosts with `pmset autorestart 1`.
 */
export async function executePowerCycle(
  targetId: string,
  plug: PowerPlugConfig,
  options: { offSeconds?: number; cooldownSeconds?: number } = {},
): Promise<PowerCycleResult> {
  const rawCooldownSeconds = options.cooldownSeconds ?? 120;
  if (!Number.isFinite(rawCooldownSeconds) || rawCooldownSeconds < 0) {
    throw new Error("Power-cycle cooldownSeconds must be a finite non-negative number.");
  }
  const cooldownSeconds = Math.min(rawCooldownSeconds, MAX_COOLDOWN_SECONDS);
  const cooldownMs = cooldownSeconds * 1000;

  const rawOffSeconds = options.offSeconds ?? 5;
  if (!Number.isFinite(rawOffSeconds)) {
    throw new Error("Power-cycle offSeconds must be a finite number.");
  }
  const offSeconds = Math.max(3, Math.min(30, Math.round(rawOffSeconds)));

  const url = validatePlugUrl(plug.url);
  if (plug.provider === "home-assistant") {
    if (!plug.entityId) {
      throw new Error("Home Assistant power provider requires entityId (e.g. script.cycle_mac_mini).");
    }
    if (!HOME_ASSISTANT_ENTITY_ID_PATTERN.test(plug.entityId)) {
      throw new Error("Invalid Home Assistant entityId (expected domain.entity_name).");
    }
  }

  const baseUrl = url.toString().replace(/\/$/, "");
  const urlHash = createHash("sha256").update(baseUrl).digest("hex").slice(0, 16);
  const cooldownKey = `${targetId}:${plug.provider}:${urlHash}`;
  const now = Date.now();
  const persistedCooldowns = loadCooldownState();
  const previousCycle = Math.max(
    lastCycleByTarget.get(cooldownKey) ?? 0,
    persistedCooldowns[cooldownKey] ?? 0,
  );
  if (now - previousCycle < cooldownMs) {
    const remaining = Math.ceil((cooldownMs - (now - previousCycle)) / 1000);
    throw new Error(
      `Power-cycle cooldown active for target "${targetId}" (${remaining}s remaining).`,
    );
  }
  if (inFlightCycles.has(cooldownKey)) {
    throw new Error(`Power-cycle already in progress for target "${targetId}".`);
  }
  inFlightCycles.add(cooldownKey);

  let fetchStarted = false;
  let cooldownRecorded = false;
  try {
    const authToken = plug.authTokenRef
      ? resolveSecret(plug.authTokenRef, `smart plug auth token for ${targetId}`)
      : undefined;
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

    let res: Response;
    fetchStarted = true;
    if (plug.provider === "shelly-gen2") {
      // Shelly Gen2 RPC: Switch.Set with toggle_after turns OFF then automatically back ON device-side!
      const switchId = plug.switchId ?? 0;
      const endpoint = `${baseUrl}/rpc/Switch.Set`;
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ id: switchId, on: false, toggle_after: offSeconds }),
        redirect: "error",
        signal,
      });
    } else if (plug.provider === "tasmota") {
      // Tasmota Backlog: Power Off -> Delay (in 0.1s ticks) -> Power On (device-side!)
      const ticks = offSeconds * 10;
      const cmnd = encodeURIComponent(`Backlog Power1 0; Delay ${ticks}; Power1 1`);
      const endpoint = `${baseUrl}/cm?cmnd=${cmnd}`;
      res = await fetch(endpoint, {
        method: "GET",
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
        redirect: "error",
        signal,
      });
    } else if (plug.provider === "home-assistant") {
      const entityId = plug.entityId!;
      const domain = entityId.split(".")[0]!;
      const service = domain === "script" ? "turn_on" : "toggle";
      const endpoint = `${baseUrl}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`;
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ entity_id: entityId }),
        redirect: "error",
        signal,
      });
    } else {
      // generic-http webhook
      res = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ target: targetId, action: "power-cycle", offSeconds }),
        redirect: "error",
        signal,
      });
    }

    await discardResponseBody(res);
    if (!res.ok) {
      throw new Error(`Power provider "${plug.provider}" failed (HTTP ${res.status}).`);
    }

    const completedAt = Date.now();
    recordCooldown(cooldownKey, completedAt);
    cooldownRecorded = true;
    const restoreNote =
      plug.provider === "generic-http" ? "requires receiver-managed restore" : "auto-restore";
    return {
      provider: plug.provider,
      ok: true,
      message: `Triggered ${plug.provider} power cycle (${offSeconds}s off, ${restoreNote}).`,
      cooldownUntil: new Date(completedAt + cooldownMs).toISOString(),
    };
  } catch (err) {
    if (fetchStarted && !cooldownRecorded) {
      recordCooldown(cooldownKey, Date.now());
      cooldownRecorded = true;
    }
    throw err;
  } finally {
    inFlightCycles.delete(cooldownKey);
  }
}
