import type { ExecResult } from "../transport/ssh.js";
import { shellQuote, type TargetExecutor } from "../transport/target.js";
import { getDesktopOrigin } from "./desktop.js";
import { SECURE_INPUT_PID_COMMAND } from "./session.js";

export interface PromptButton {
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DetectedPrompt {
  kind:
    | "security-agent"
    | "tcc-consent"
    | "keychain"
    | "system-settings-privacy"
    | "loginwindow"
    | "other-system-alert";
  ownerName: string;
  windowTitle: string;
  pid: number;
  bounds: { x: number; y: number; width: number; height: number };
  buttons: PromptButton[];
  requiresElevatedBackend: boolean;
}

export interface PromptInspectionResult {
  source: "t3nokvm-macos-helper" | "window-list" | "unavailable";
  available: boolean;
  hasProtectedPrompt: boolean;
  prompts: DetectedPrompt[];
  error?: string;
}

export interface ProtectedPromptDetection {
  protectedActive: boolean;
  available: boolean;
  failClosed: boolean;
  reason: string;
  inspection?: PromptInspectionResult;
}

export interface FocusInspectionResult {
  available: boolean;
  frontmostApp: string;
  frontmostPid: number;
  focusedRole: string;
  isSecureTextField: boolean;
  ownedByProtectedAuth: boolean;
  verifiedCodeSignature?: boolean;
  signingIdentifier?: string | null;
  error?: string;
}

const PROTECTED_OWNERS: Record<string, DetectedPrompt["kind"]> = {
  SecurityAgent: "security-agent",
  CoreServicesUIAgent: "tcc-consent",
  UserNotificationCenter: "tcc-consent",
  universalAccessAuthWarn: "tcc-consent",
  CoreAuthUI: "security-agent",
  LocalAuthenticationUIAgent: "security-agent",
  AuthenticationServicesAgent: "security-agent",
  loginwindow: "loginwindow",
  "Keychain Circle Notification": "keychain",
};

/** Lists windows larger than 80x40, including the off-screen ones that host System Settings pages. */
const LIST_WINDOWS_JXA = `
ObjC.import("CoreGraphics");
ObjC.import("AppKit");
const list = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID);
const windows = ObjC.deepUnwrap(ObjC.castRefToObject(list));
if (!Array.isArray(windows)) throw new Error("No window list: is a user logged in at the screen?");
const paths = {};
const pathOf = (pid) => {
  if (!(pid in paths)) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    paths[pid] = app.isNil() || app.executableURL.isNil() ? "" : ObjC.unwrap(app.executableURL.path);
  }
  return paths[pid];
};
JSON.stringify(windows.filter((w) => w.kCGWindowBounds.Width > 80 && w.kCGWindowBounds.Height > 40).map((w) => ({
  number: w.kCGWindowNumber,
  onScreen: Boolean(w.kCGWindowIsOnscreen),
  ownerName: String(w.kCGWindowOwnerName || ""),
  ownerPath: pathOf(w.kCGWindowOwnerPID),
  windowTitle: String(w.kCGWindowName || ""),
  pid: w.kCGWindowOwnerPID,
  layer: w.kCGWindowLayer,
  bounds: { x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y, width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height },
})));
`;

export interface ListedWindow {
  number: number;
  onScreen: boolean;
  ownerName: string;
  ownerPath: string;
  windowTitle: string;
  pid: number;
  layer: number;
  bounds: { x: number; y: number; width: number; height: number };
}

const SETTINGS_APP_PATH = "/System/Applications/System Settings.app/";
const SYSTEM_EXTENSIONS_PATH = "/System/Library/ExtensionKit/Extensions/";
const PRIVACY_PAGE_PATH = `${SYSTEM_EXTENSIONS_PATH}SecurityPrivacyExtension.appex/`;

/**
 * Returns the window of the Privacy & Security page while System Settings is showing it.
 *
 * Measured on macOS 15.7.4 (2026-12-22): each visit to a page creates a window owned by that page's
 * own process, and windows of earlier pages can linger. The newest page window is the visible one.
 */
export function findVisiblePrivacyPage(windows: ListedWindow[]): ListedWindow | null {
  if (!windows.some((w) => w.onScreen && w.ownerPath.startsWith(SETTINGS_APP_PATH))) return null;
  const newestFirst = [...windows].sort((a, b) => b.number - a.number);
  const privacy = newestFirst.find((w) => w.ownerPath.startsWith(PRIVACY_PAGE_PATH));
  if (!privacy) return null;
  const newestPage = newestFirst.find(
    (w) =>
      w.bounds.width === privacy.bounds.width &&
      w.ownerPath.includes(".appex/") &&
      (w.ownerPath.startsWith(SYSTEM_EXTENSIONS_PATH) || w.ownerPath.startsWith(SETTINGS_APP_PATH)),
  );
  return newestPage === privacy ? privacy : null;
}

export async function inspectActivePrompts(
  exec: TargetExecutor,
): Promise<PromptInspectionResult> {
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";

  // 1. Prefer native Swift helper (`t3nokvm-macos inspect-prompts`) if installed (includes AXUIElement buttons)
  const helperRes = await exec.execShell(
    `if [ -x ${shellQuote(helperPath)} ]; then ${shellQuote(helperPath)} inspect-prompts; fi`,
    { timeoutMs: 8000 },
  );
  if (helperRes.exitCode === 0 && helperRes.stdout.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(helperRes.stdout) as Partial<PromptInspectionResult>;
      if (Array.isArray(parsed.prompts)) {
        const available = parsed.available !== false;
        return {
          source: available ? "t3nokvm-macos-helper" : "unavailable",
          available,
          hasProtectedPrompt: Boolean(parsed.hasProtectedPrompt),
          prompts: parsed.prompts,
          error: parsed.error,
        };
      }
    } catch {
      // Fall through to the window list fallback
    }
  }

  // 2. Fallback for Macs without the helper: read the window list with built-in `osascript`
  const res = await exec.execShell(
    `/usr/bin/osascript -l JavaScript -e ${shellQuote(LIST_WINDOWS_JXA)}`,
    { timeoutMs: 8000 },
  );

  if (res.exitCode !== 0) {
    return {
      source: "unavailable",
      available: false,
      hasProtectedPrompt: false,
      prompts: [],
      error: (res.stdout + " " + res.stderr).trim() || `exit ${res.exitCode}`,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(res.stdout.trim());
  } catch (err) {
    return {
      source: "unavailable",
      available: false,
      hasProtectedPrompt: false,
      prompts: [],
      error: `Failed to parse window list: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!Array.isArray(raw)) {
    const errText =
      raw && typeof raw === "object" && "error" in raw
        ? String((raw as { error: unknown }).error)
        : "Unexpected non-array prompt inspection response";
    return {
      source: "unavailable",
      available: false,
      hasProtectedPrompt: false,
      prompts: [],
      error: errText,
    };
  }

  const prompts: DetectedPrompt[] = [];
  const windows = raw as ListedWindow[];
  const privacyPage = findVisiblePrivacyPage(windows);
  for (const item of windows) {
    let kind: DetectedPrompt["kind"] | null = null;
    if (item === privacyPage) kind = "system-settings-privacy";
    else if (item.onScreen) kind = PROTECTED_OWNERS[item.ownerName] ?? null;
    if (kind === "security-agent" && /keychain/i.test(item.windowTitle)) {
      kind = "keychain";
    }
    // Ignore background loginwindow wallpaper layers (layer < 0)
    if (kind === "loginwindow" && item.layer < 0) {
      continue;
    }
    if (kind) {
      prompts.push({
        kind,
        ownerName: item.ownerName,
        windowTitle: item.windowTitle,
        pid: item.pid,
        bounds: item.bounds,
        buttons: [],
        requiresElevatedBackend: true,
      });
    }
  }

  return {
    source: "window-list",
    available: true,
    hasProtectedPrompt: prompts.length > 0,
    prompts,
  };
}

/** Like `inspectActivePrompts`, with positions that can be passed to a click or found in a screenshot. */
export async function inspectPromptPositions(exec: TargetExecutor): Promise<PromptInspectionResult> {
  const result = await inspectActivePrompts(exec);
  if (result.prompts.length === 0) return result;
  const origin = await getDesktopOrigin(exec).catch(() => ({ x: 0, y: 0 }));
  const shift = <T extends { x: number; y: number }>(rect: T): T => ({
    ...rect,
    x: rect.x - origin.x,
    y: rect.y - origin.y,
  });
  return {
    ...result,
    prompts: result.prompts.map((p) => ({
      ...p,
      bounds: shift(p.bounds),
      buttons: p.buttons.map(shift),
    })),
  };
}

/**
 * Fail-closed server-side protected prompt check.
 * If prompt inspection throws, errors, or returns `available: false`, the display
 * is treated as protected (`protectedActive: true`).
 */
export async function detectProtectedPrompts(
  exec: TargetExecutor,
  inspector: (exec: TargetExecutor) => Promise<PromptInspectionResult> = inspectActivePrompts,
): Promise<ProtectedPromptDetection> {
  try {
    const inspection = await inspector(exec);
    if (!inspection || inspection.available !== true) {
      return {
        protectedActive: true,
        available: false,
        failClosed: true,
        reason: `Prompt inspection unavailable (fail-closed): ${inspection?.error ?? "inspector reported available=false"}`,
        inspection,
      };
    }
    if (inspection.hasProtectedPrompt) {
      return {
        protectedActive: true,
        available: true,
        failClosed: false,
        reason: `Protected macOS prompt active (${inspection.prompts.map((p) => p.ownerName).join(", ") || "detected"}).`,
        inspection,
      };
    }
    return {
      protectedActive: false,
      available: true,
      failClosed: false,
      reason: "No protected macOS prompt detected.",
      inspection,
    };
  } catch (err) {
    return {
      protectedActive: true,
      available: false,
      failClosed: true,
      reason: `Prompt inspection failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const PROMPT_REQUESTER_COMMAND = `/usr/bin/log show --last 10m --info --style compact --predicate 'process == "SecurityAgent" AND eventMessage BEGINSWITH "Will use icon for path: "'`;

/**
 * The program that opened the latest administrator prompt, as macOS logged it (measured on macOS
 * 15.8.3 and 26.7.3, 2026-12-23). Undefined when macOS does not say or the log cannot be read.
 */
export async function readPromptRequester(exec: TargetExecutor): Promise<string | undefined> {
  const res = await exec.execShell(PROMPT_REQUESTER_COMMAND, { timeoutMs: 10_000 }).catch(() => null);
  return res?.stdout.match(/(?<=Will use icon for path: ).+/g)?.at(-1)?.trim();
}

const SECURE_INPUT_MARKER = "--- secure-input ---";

/**
 * Prints the process holding secure keyboard input, one fact per line. macOS turns that on only
 * while a password field has focus, and reports it without Accessibility permission.
 */
const SECURE_INPUT_OWNER_SCRIPT = [
  `echo; echo "${SECURE_INPUT_MARKER}"`,
  `pid=$(${SECURE_INPUT_PID_COMMAND})`,
  'if [ -n "$pid" ] && codesign --verify -R="anchor apple" "$pid" 2>/dev/null; then echo "$pid"; ps -o comm= -p "$pid"; codesign -dv "$pid" 2>&1 | sed -n "s/^Identifier=//p"; lsappinfo info -only pid "$(lsappinfo front)"; fi',
].join("; ");

const PROTECTED_AUTH_IDENTIFIERS = new Set([
  "com.apple.SecurityAgent",
  "com.apple.loginwindow",
  "com.apple.CoreServicesUIAgent",
  "com.apple.UserNotificationCenter",
  "com.apple.LocalAuthenticationUIAgent",
  "com.apple.CoreAuthUI",
  "com.apple.AuthenticationServicesAgent",
]);

/** Recognises a focused password field of a frontmost, Apple-signed macOS authentication process. */
function parseSecureInputOwner(output: string): FocusInspectionResult | null {
  const [pidLine, path, identifier, front] = output.trim().split(/\r?\n/).map((line) => line.trim());
  const pid = Number(pidLine);
  if (!pid || !path || !identifier || front !== `"pid"=${pid}`) return null;
  if (!path.startsWith("/System/Library/") || !PROTECTED_AUTH_IDENTIFIERS.has(identifier)) return null;
  return {
    available: true,
    frontmostApp: path.slice(path.lastIndexOf("/") + 1),
    frontmostPid: pid,
    focusedRole: "secure-keyboard-input",
    isSecureTextField: true,
    ownedByProtectedAuth: true,
    verifiedCodeSignature: true,
    signingIdentifier: identifier,
  };
}

/**
 * Inspects the focused application and UI element via `t3nokvm-macos inspect-focus`. When that is
 * unavailable, as over SSH without Accessibility permission, a focused password field of a macOS
 * authentication prompt is still recognised by its secure keyboard input. Anything else fails
 * closed (`available: false`).
 */
export async function inspectFocus(exec: TargetExecutor): Promise<FocusInspectionResult> {
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  const helper = shellQuote(helperPath);
  try {
    const res = await exec.execShell(
      `if [ -x ${helper} ]; then ${helper} inspect-focus; s=$?; else s=127; fi; ${SECURE_INPUT_OWNER_SCRIPT}; exit $s`,
      { timeoutMs: 8000 },
    );
    const [helperOutput = "", secureInputOutput = ""] = res.stdout.split(SECURE_INPUT_MARKER);
    const fromHelper = parseHelperFocus({ ...res, stdout: helperOutput }, helperPath);
    if (fromHelper.available) return fromHelper;
    return parseSecureInputOwner(secureInputOutput) ?? fromHelper;
  } catch (err) {
    return unavailableFocus(err instanceof Error ? err.message : String(err));
  }
}

function unavailableFocus(error: string): FocusInspectionResult {
  return {
    available: false,
    frontmostApp: "",
    frontmostPid: 0,
    focusedRole: "",
    isSecureTextField: false,
    ownedByProtectedAuth: false,
    error,
  };
}

function parseHelperFocus(res: ExecResult, helperPath: string): FocusInspectionResult {
  if (res.exitCode === 127) {
    return unavailableFocus(`Native helper "${helperPath}" is not installed or not executable.`);
  }
  if (res.exitCode !== 0 || !res.stdout.trim().startsWith("{")) {
    return unavailableFocus(
      (res.stdout + " " + res.stderr).trim() || `inspect-focus exited ${res.exitCode}`,
    );
  }

  const parsed = JSON.parse(res.stdout.trim()) as Partial<FocusInspectionResult>;
  const verifiedCodeSignature =
    typeof parsed.verifiedCodeSignature === "boolean"
      ? parsed.verifiedCodeSignature
      : undefined;
  const signingIdentifier =
    typeof parsed.signingIdentifier === "string"
      ? parsed.signingIdentifier
      : parsed.signingIdentifier === null
        ? null
        : undefined;
  return {
    available: parsed.available === true,
    frontmostApp: typeof parsed.frontmostApp === "string" ? parsed.frontmostApp : "",
    frontmostPid: typeof parsed.frontmostPid === "number" ? parsed.frontmostPid : 0,
    focusedRole: typeof parsed.focusedRole === "string" ? parsed.focusedRole : "",
    isSecureTextField: parsed.isSecureTextField === true,
    ownedByProtectedAuth:
      parsed.ownedByProtectedAuth === true && verifiedCodeSignature !== false,
    verifiedCodeSignature,
    signingIdentifier,
    error: typeof parsed.error === "string" ? parsed.error : undefined,
  };
}
