import type { BackendType } from "../config/schema.js";
import { DEFAULT_DRAG_MS, MAX_DRAG_MS, MAX_SCROLL_DELTA, type RfbClient } from "../rfb/client.js";
import {
  composeLogicalDesktop,
  logicalDesktopSize,
  toFramebufferPoint,
  type Rect,
  type RemoteDisplay,
} from "../rfb/displays.js";
import { encodeRgbaToPngAsync } from "../rfb/png.js";
import { resolveSecret } from "../security/secrets.js";
import { shellQuote, type TargetExecutor } from "../transport/target.js";
import { getDesktopOrigin } from "./desktop.js";
import {
  inspectMacHealth,
  isScreenLocked,
  relocksOnDisconnect,
  type MacHealthReport,
} from "./health.js";
import { LAYOUT_DEPENDENT_KEYS, withAsciiLayout } from "./input-source.js";
import { inspectFocus, readPromptRequester, type FocusInspectionResult } from "./prompts.js";

export type CoordinateSpace = "logical" | "framebuffer";

export interface CaptureResult {
  backendUsed: "rfb" | "screencapturekit";
  /** Dimensions of the returned PNG. */
  width: number;
  height: number;
  /** Coordinate space of the returned PNG's pixels ("logical" matches mac_click's default). */
  imageCoordinateSpace: CoordinateSpace;
  framebufferWidth?: number;
  framebufferHeight?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  /** Framebuffer pixels per point on the main screen. */
  scaleFactor?: number;
  /** Every screen's position in points, when there is more than one. */
  displays?: Array<Rect & { scaleFactor: number }>;
  pngBase64: string;
  byteLength: number;
  desktopName?: string;
}

/** A 5K Retina PNG as base64 JSON can exceed the 4 MiB default command output cap. */
export const SCK_SCREENSHOT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const logicalSizeCache = new Map<string, { width: number; height: number; expiresAt: number }>();

const MAIN_DISPLAY_SIZE_JXA = `
ObjC.import("CoreGraphics");
const bounds = $.CGDisplayBounds($.CGMainDisplayID());
bounds.size.width + " " + bounds.size.height;
`;

export async function getLogicalDisplaySize(
  exec: TargetExecutor,
): Promise<{ width: number; height: number } | null> {
  const cached = logicalSizeCache.get(exec.target.id);
  if (cached && cached.expiresAt > Date.now()) {
    return { width: cached.width, height: cached.height };
  }
  const res = await exec.execShell(
    `/usr/bin/osascript -l JavaScript -e ${shellQuote(MAIN_DISPLAY_SIZE_JXA)}`,
    { timeoutMs: 6000 },
  );
  const parts = res.stdout.trim().split(/\s+/).map(Number);
  if (parts.length === 2 && parts[0]! > 0 && parts[1]! > 0) {
    const val = { width: parts[0]!, height: parts[1]!, expiresAt: Date.now() + 60_000 };
    logicalSizeCache.set(exec.target.id, val);
    return { width: val.width, height: val.height };
  }
  return null;
}

/** The Mac's screens. Servers that do not describe them are treated as having one. */
async function displaysOrMain(
  exec: TargetExecutor,
  displays: RemoteDisplay[],
  framebuffer: { width: number; height: number },
): Promise<RemoteDisplay[]> {
  if (displays.length > 0) return displays;
  const logical = await getLogicalDisplaySize(exec).catch(() => null);
  if (!logical) return [];
  return [
    {
      logical: { x: 0, y: 0, ...logical },
      framebuffer: { x: 0, y: 0, width: framebuffer.width, height: framebuffer.height },
    },
  ];
}

async function resolveRfbCoords(
  exec: TargetExecutor,
  client: RfbClient,
  x: number,
  y: number,
  coordinateSpace: CoordinateSpace,
): Promise<{ x: number; y: number }> {
  if (coordinateSpace === "framebuffer") return { x, y };
  const displays = await displaysOrMain(exec, await client.currentDisplays(), client);
  return displays.length > 0 ? toFramebufferPoint(displays, x, y) : { x, y };
}

/** The brightness (0 to 255) of the screen at each of the given desktop points. */
export async function readBrightness(
  exec: TargetExecutor,
  points: { x: number; y: number }[],
): Promise<number[]> {
  return exec.withRfb(async (client) => {
    const frame = await client.captureRawFrame();
    const displays = await displaysOrMain(exec, frame.displays, frame);
    return points.map((point) => {
      const { x, y } = displays.length > 0 ? toFramebufferPoint(displays, point.x, point.y) : point;
      const at = (Math.round(y) * frame.width + Math.round(x)) * 4;
      return (frame.rgba[at]! + frame.rgba[at + 1]! + frame.rgba[at + 2]!) / 3;
    });
  });
}

/** Rounded global macOS coordinates for the helpers, which measure from the main screen's corner. */
async function toQuartzPoint(
  exec: TargetExecutor,
  x: number,
  y: number,
): Promise<{ x: number; y: number }> {
  const origin = await getDesktopOrigin(exec);
  return { x: Math.round(x + origin.x), y: Math.round(y + origin.y) };
}

export interface InputResult {
  backendUsed: "rfb" | "driverkit" | "cgevent";
  action: string;
  details: string;
  warning?: string;
  /** The program whose administrator prompt received the password, when macOS names it. */
  requestedBy?: string;
}

const MAX_TEXT_LENGTH = 4096;
const UNLOCK_TIMEOUT_MS = 5000;

function assertFiniteCoordinate(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${name} coordinate: must be a finite number.`);
  }
}

function validateClickCount(clickCount: number): number {
  if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) {
    throw new Error(`Invalid clickCount: must be an integer between 1 and 3.`);
  }
  return clickCount;
}

function validateDeltaY(deltaY: number): number {
  if (typeof deltaY !== "number" || !Number.isFinite(deltaY) || Math.abs(deltaY) > MAX_SCROLL_DELTA) {
    throw new Error(
      `Invalid deltaY: must be a finite number between -${MAX_SCROLL_DELTA} and ${MAX_SCROLL_DELTA}.`,
    );
  }
  return deltaY;
}

export async function resolveEffectiveBackend(
  exec: TargetExecutor,
  requested: BackendType,
  isProtectedContext: boolean,
): Promise<"rfb" | "driverkit" | "cgevent"> {
  if (requested !== "auto") {
    return requested;
  }
  const preferred = exec.target.preferredBackend;
  if (preferred !== "auto") {
    return preferred;
  }

  // For protected contexts (TCC, Keychain, SecurityAgent, Lock Screen), prefer DriverKit
  // hardware HID if active+installed, otherwise native RFB (`screensharingd`).
  if (isProtectedContext) {
    const vhidPath = exec.target.vhidHelperPath ?? "/usr/local/bin/t3nokvm-vhid";
    const check = await exec.execShell(
      `if [ -x ${shellQuote(vhidPath)} ] && [ -S "/Library/Application Support/org.pqrs/tmp/rootonly/karabiner_virtual_hid_device_service.sock" ]; then echo DRIVERKIT; else echo RFB; fi`,
      { timeoutMs: 4000 },
    );
    return check.stdout.trim() === "DRIVERKIT" ? "driverkit" : "rfb";
  }

  // Default reliable zero-driver backend across all macOS states: native RFB (`screensharingd`)
  return "rfb";
}

export async function captureScreenshot(
  exec: TargetExecutor,
  preferScreenCaptureKit = false,
  downscaleToLogical = false,
): Promise<CaptureResult> {
  if (preferScreenCaptureKit) {
    const logical = await getLogicalDisplaySize(exec).catch(() => null);
    const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
    const res = await exec.execShell(
      `if [ -x ${shellQuote(helperPath)} ]; then ${shellQuote(helperPath)} screenshot --base64; fi`,
      { timeoutMs: 12000, maxOutputBytes: SCK_SCREENSHOT_MAX_OUTPUT_BYTES },
    );
    if (res.exitCode === 0 && res.stdout.trim().startsWith("{")) {
      const parsed = JSON.parse(res.stdout) as {
        width: number;
        height: number;
        pngBase64: string;
      };
      const buf = Buffer.from(parsed.pngBase64, "base64");
      return {
        backendUsed: "screencapturekit",
        width: parsed.width,
        height: parsed.height,
        imageCoordinateSpace: "framebuffer",
        framebufferWidth: parsed.width,
        framebufferHeight: parsed.height,
        logicalWidth: logical?.width,
        logicalHeight: logical?.height,
        scaleFactor: logical ? roundScale(parsed.width / logical.width) : undefined,
        pngBase64: parsed.pngBase64,
        byteLength: buf.length,
      };
    }
  }

  return exec.withRfb(async (client) => {
    const frame = await client.captureRawFrame(15000);
    const displays = await displaysOrMain(exec, frame.displays, frame);
    const shrink =
      downscaleToLogical &&
      displays.length > 0 &&
      displays.every(
        ({ logical, framebuffer }) =>
          logical.width <= framebuffer.width && logical.height <= framebuffer.height,
      );
    const image = shrink ? composeLogicalDesktop(frame.rgba, frame.width, displays) : frame;
    const png = await encodeRgbaToPngAsync(image.rgba, image.width, image.height, { opaque: true });
    const logical = displays.length > 0 ? logicalDesktopSize(displays) : undefined;
    const screens = displays.map((d) => ({
      ...d.logical,
      scaleFactor: roundScale(d.framebuffer.width / d.logical.width),
    }));
    return {
      backendUsed: "rfb",
      width: image.width,
      height: image.height,
      imageCoordinateSpace: shrink ? "logical" : "framebuffer",
      framebufferWidth: frame.width,
      framebufferHeight: frame.height,
      logicalWidth: logical?.width,
      logicalHeight: logical?.height,
      scaleFactor: screens[0]?.scaleFactor,
      displays: screens.length > 1 ? screens : undefined,
      pngBase64: png.toString("base64"),
      byteLength: png.length,
      desktopName: frame.desktopName,
    };
  });
}

function roundScale(scale: number): number {
  return Number(scale.toFixed(2));
}

export async function performClick(
  exec: TargetExecutor,
  opts: {
    x: number;
    y: number;
    button?: "left" | "middle" | "right";
    clickCount?: number;
    backend?: BackendType;
    isProtectedContext?: boolean;
    coordinateSpace?: CoordinateSpace;
  },
): Promise<InputResult> {
  assertFiniteCoordinate(opts.x, "x");
  assertFiniteCoordinate(opts.y, "y");
  const button = opts.button ?? "left";
  const clickCount = validateClickCount(opts.clickCount ?? 1);
  const coordSpace = opts.coordinateSpace ?? "logical";
  const backend = await resolveEffectiveBackend(
    exec,
    opts.backend ?? "auto",
    opts.isProtectedContext ?? false,
  );

  if (backend === "rfb") {
    let targetX = opts.x;
    let targetY = opts.y;
    await exec.withRfb(async (client) => {
      const mapped = await resolveRfbCoords(exec, client, opts.x, opts.y, coordSpace);
      targetX = mapped.x;
      targetY = mapped.y;
      await client.click(targetX, targetY, button, clickCount);
    });
    return {
      backendUsed: "rfb",
      action: "click",
      details: `RFB ${button} click (x${clickCount}) at framebuffer (${targetX}, ${targetY}) [input ${coordSpace} (${opts.x}, ${opts.y})]`,
    };
  }

  if (backend === "driverkit") {
    const vhidPath = exec.target.vhidHelperPath ?? "/usr/local/bin/t3nokvm-vhid";
    const point = await toQuartzPoint(exec, opts.x, opts.y);
    const res = await exec.execShell(
      `sudo -n ${shellQuote(vhidPath)} click --x ${point.x} --y ${point.y} --button ${button} --count ${clickCount}`,
      { timeoutMs: 10000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`DriverKit HID click failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return {
      backendUsed: "driverkit",
      action: "click",
      details: `DriverKit VirtualHID ${button} click (x${clickCount}) at (${opts.x}, ${opts.y})`,
    };
  }

  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  const point = await toQuartzPoint(exec, opts.x, opts.y);
  const res = await exec.execShell(
    `${shellQuote(helperPath)} click --x ${point.x} --y ${point.y} --button ${button} --count ${clickCount}`,
    { timeoutMs: 10000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`CGEvent click failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return {
    backendUsed: "cgevent",
    action: "click",
    details: `CGEvent ${button} click (x${clickCount}) at (${opts.x}, ${opts.y})`,
  };
}

/** Always uses Screen Sharing: the DriverKit and CGEvent helpers have no drag command. */
export async function performDrag(
  exec: TargetExecutor,
  opts: {
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    durationMs?: number;
    coordinateSpace?: CoordinateSpace;
  },
): Promise<InputResult> {
  assertFiniteCoordinate(opts.fromX, "fromX");
  assertFiniteCoordinate(opts.fromY, "fromY");
  assertFiniteCoordinate(opts.toX, "toX");
  assertFiniteCoordinate(opts.toY, "toY");
  const durationMs = opts.durationMs ?? DEFAULT_DRAG_MS;
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > MAX_DRAG_MS) {
    throw new Error(`Invalid durationMs: must be between 0 and ${MAX_DRAG_MS}.`);
  }
  const coordSpace = opts.coordinateSpace ?? "logical";
  await exec.withRfb(async (client) => {
    const map = (x: number, y: number) =>
      resolveRfbCoords(exec, client, x, y, coordSpace);
    await client.drag(await map(opts.fromX, opts.fromY), await map(opts.toX, opts.toY), durationMs);
  });
  return {
    backendUsed: "rfb",
    action: "drag",
    details: `RFB drag from (${opts.fromX}, ${opts.fromY}) to (${opts.toX}, ${opts.toY}) [input ${coordSpace}]`,
  };
}

export async function performMove(
  exec: TargetExecutor,
  opts: {
    x: number;
    y: number;
    backend?: BackendType;
    coordinateSpace?: CoordinateSpace;
    isProtectedContext?: boolean;
  },
): Promise<InputResult> {
  assertFiniteCoordinate(opts.x, "x");
  assertFiniteCoordinate(opts.y, "y");
  const backend = await resolveEffectiveBackend(
    exec,
    opts.backend ?? "auto",
    opts.isProtectedContext ?? false,
  );
  const coordSpace = opts.coordinateSpace ?? "logical";
  if (backend === "rfb") {
    let targetX = opts.x;
    let targetY = opts.y;
    await exec.withRfb(async (client) => {
      const mapped = await resolveRfbCoords(exec, client, opts.x, opts.y, coordSpace);
      targetX = mapped.x;
      targetY = mapped.y;
      await client.move(targetX, targetY);
    });
    return {
      backendUsed: "rfb",
      action: "move",
      details: `RFB move to framebuffer (${targetX}, ${targetY})`,
    };
  }
  if (backend === "driverkit") {
    const vhidPath = exec.target.vhidHelperPath ?? "/usr/local/bin/t3nokvm-vhid";
    const point = await toQuartzPoint(exec, opts.x, opts.y);
    const res = await exec.execShell(
      `sudo -n ${shellQuote(vhidPath)} move --x ${point.x} --y ${point.y}`,
      { timeoutMs: 10000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`DriverKit move failed: ${res.stderr.trim()}`);
    }
    return {
      backendUsed: "driverkit",
      action: "move",
      details: `DriverKit VirtualHID move to (${opts.x}, ${opts.y})`,
    };
  }
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  const point = await toQuartzPoint(exec, opts.x, opts.y);
  const res = await exec.execShell(
    `${shellQuote(helperPath)} move --x ${point.x} --y ${point.y}`,
    { timeoutMs: 10000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`CGEvent move failed: ${res.stderr.trim()}`);
  }
  return {
    backendUsed: "cgevent",
    action: "move",
    details: `CGEvent move to (${opts.x}, ${opts.y})`,
  };
}

export async function performScroll(
  exec: TargetExecutor,
  opts: {
    x: number;
    y: number;
    deltaY: number;
    backend?: BackendType;
    coordinateSpace?: CoordinateSpace;
    isProtectedContext?: boolean;
  },
): Promise<InputResult> {
  assertFiniteCoordinate(opts.x, "x");
  assertFiniteCoordinate(opts.y, "y");
  const deltaY = validateDeltaY(opts.deltaY);
  const backend = await resolveEffectiveBackend(
    exec,
    opts.backend ?? "auto",
    opts.isProtectedContext ?? false,
  );
  const coordSpace = opts.coordinateSpace ?? "logical";
  if (backend === "rfb") {
    await exec.withRfb(async (client) => {
      const mapped = await resolveRfbCoords(exec, client, opts.x, opts.y, coordSpace);
      await client.scroll(mapped.x, mapped.y, deltaY);
    });
    return {
      backendUsed: "rfb",
      action: "scroll",
      details: `RFB scroll deltaY=${deltaY} at (${opts.x}, ${opts.y})`,
    };
  }
  if (backend === "driverkit") {
    throw new Error(
      "Scroll is not supported by the DriverKit VirtualHID backend. Use the RFB or CGEvent backend for scroll.",
    );
  }
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  const point = await toQuartzPoint(exec, opts.x, opts.y);
  const res = await exec.execShell(
    `${shellQuote(helperPath)} scroll --x ${point.x} --y ${point.y} --dy ${Math.round(deltaY)}`,
    { timeoutMs: 10000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`Scroll failed: ${res.stderr.trim()}`);
  }
  return {
    backendUsed: "cgevent",
    action: "scroll",
    details: `CGEvent scroll deltaY=${deltaY} at (${opts.x}, ${opts.y})`,
  };
}

export async function performTypeText(
  exec: TargetExecutor,
  opts: {
    text: string;
    pressEnter?: boolean;
    backend?: BackendType;
    isProtectedContext?: boolean;
  },
): Promise<InputResult> {
  if (typeof opts.text !== "string" || opts.text.length > MAX_TEXT_LENGTH) {
    throw new Error(`Invalid text: must be at most ${MAX_TEXT_LENGTH} characters.`);
  }
  const backend = await resolveEffectiveBackend(
    exec,
    opts.backend ?? "auto",
    opts.isProtectedContext ?? false,
  );
  if (backend === "rfb") {
    await withAsciiLayout(exec, () =>
      exec.withRfb(async (client) => {
        await client.typeText(opts.text);
        if (opts.pressEnter) {
          await client.pressShortcut("return");
        }
      }),
    );
    return {
      backendUsed: "rfb",
      action: "type",
      details: `RFB typed ${opts.text.length} chars${opts.pressEnter ? " + Return" : ""}`,
    };
  }

  if (backend === "driverkit") {
    const vhidPath = exec.target.vhidHelperPath ?? "/usr/local/bin/t3nokvm-vhid";
    const enterFlag = opts.pressEnter ? " --enter" : "";
    const res = await exec.execShell(
      `sudo -n ${shellQuote(vhidPath)} type${enterFlag}`,
      { stdin: opts.text, timeoutMs: 15000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`DriverKit type failed: ${res.stderr.trim()}`);
    }
    return {
      backendUsed: "driverkit",
      action: "type",
      details: `DriverKit VirtualHID typed ${opts.text.length} chars${opts.pressEnter ? " + Return" : ""}`,
    };
  }

  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  const enterFlag = opts.pressEnter ? " --enter" : "";
  const res = await exec.execShell(
    `${shellQuote(helperPath)} type${enterFlag}`,
    { stdin: opts.text, timeoutMs: 15000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`CGEvent type failed: ${res.stderr.trim()}`);
  }
  return {
    backendUsed: "cgevent",
    action: "type",
    details: `CGEvent typed ${opts.text.length} chars${opts.pressEnter ? " + Return" : ""}`,
  };
}

export async function performKeyShortcut(
  exec: TargetExecutor,
  opts: {
    shortcut: string;
    backend?: BackendType;
    isProtectedContext?: boolean;
  },
): Promise<InputResult> {
  const backend = await resolveEffectiveBackend(
    exec,
    opts.backend ?? "auto",
    opts.isProtectedContext ?? false,
  );
  if (backend === "rfb") {
    const press = () => exec.withRfb((client) => client.pressShortcut(opts.shortcut));
    await (LAYOUT_DEPENDENT_KEYS.test(opts.shortcut) ? withAsciiLayout(exec, press) : press());
    return {
      backendUsed: "rfb",
      action: "key",
      details: `RFB shortcut "${opts.shortcut}"`,
    };
  }
  if (backend === "driverkit") {
    const vhidPath = exec.target.vhidHelperPath ?? "/usr/local/bin/t3nokvm-vhid";
    const res = await exec.execShell(
      `sudo -n ${shellQuote(vhidPath)} key ${shellQuote(opts.shortcut)}`,
      { timeoutMs: 10000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`DriverKit key shortcut failed: ${res.stderr.trim()}`);
    }
    return {
      backendUsed: "driverkit",
      action: "key",
      details: `DriverKit VirtualHID shortcut "${opts.shortcut}"`,
    };
  }
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  const res = await exec.execShell(
    `${shellQuote(helperPath)} key ${shellQuote(opts.shortcut)}`,
    { timeoutMs: 10000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`CGEvent key shortcut failed: ${res.stderr.trim()}`);
  }
  return {
    backendUsed: "cgevent",
    action: "key",
    details: `CGEvent shortcut "${opts.shortcut}"`,
  };
}

/**
 * Zero-exposure session/dialog unlock: resolves the owner's configured login password
 * inside the trusted process and injects it directly into the active Lock Screen,
 * LoginWindow, or SecurityAgent prompt, followed by Return. The password NEVER enters
 * LLM context, MCP arguments, or audit logs.
 */
export async function performBrokeredUnlock(
  exec: TargetExecutor,
  opts: {
    wakeDisplay?: boolean;
    backend?: BackendType;
    /**
     * Retained for API compatibility; protected-target verification is always enforced.
     */
    requireProtectedTarget?: boolean;
    /** Optional test seams for deterministic health & focus verification. */
    inspectHealthFn?: (
      exec: TargetExecutor,
    ) => Promise<Pick<MacHealthReport, "screenLocked" | "restoreMachineState">>;
    isScreenLockedFn?: (exec: TargetExecutor) => Promise<boolean | null>;
    inspectFocusFn?: (exec: TargetExecutor) => Promise<FocusInspectionResult>;
  } = {},
): Promise<InputResult> {
  const inspectFocusFn = opts.inspectFocusFn ?? inspectFocus;
  const verifyFocus = async (phase: string): Promise<void> => {
    const focus = await inspectFocusFn(exec);
    if (
      !focus.available ||
      !focus.ownedByProtectedAuth ||
      !focus.isSecureTextField ||
      focus.verifiedCodeSignature === false
    ) {
      throw new Error(
        `Safety guard blocked mac_unlock_session (${phase}): screen is not locked and AX focus verification did not confirm a focused secure text field owned by a code-verified protected macOS auth process ` +
          `(available=${focus.available}, frontmostApp=${focus.frontmostApp || "unknown"}, focusedRole=${focus.focusedRole || "unknown"}, ` +
          `isSecureTextField=${focus.isSecureTextField}, ownedByProtectedAuth=${focus.ownedByProtectedAuth}, ` +
          `verifiedCodeSignature=${String(focus.verifiedCodeSignature ?? "unknown")}` +
          `${focus.error ? `, error=${focus.error}` : ""}). Refusing to type brokered password into an unverified window.`,
      );
    }
  };

  const waitForUnlock = async (): Promise<void> => {
    const deadline = Date.now() + UNLOCK_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if ((await (opts.isScreenLockedFn ?? isScreenLocked)(exec)) === false) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(
      "The password was entered, but the screen is still locked. Check the configured login password and take a screenshot before trying again.",
    );
  };

  const health = await (opts.inspectHealthFn ?? inspectMacHealth)(exec);
  const screenLocked = health.screenLocked === true;
  if (!screenLocked) {
    await verifyFocus("initial focus check");
  }

  const requester = screenLocked ? undefined : readPromptRequester(exec);

  const password = resolveSecret(
    exec.target.loginPasswordRef,
    `macOS login password for ${exec.target.id}`,
  );
  const backend = await resolveEffectiveBackend(exec, opts.backend ?? "auto", true);

  if (opts.wakeDisplay ?? true) {
    await exec.execShell("nohup caffeinate -u -t 5 </dev/null >/dev/null 2>&1 &", {
      timeoutMs: 5000,
    });
  }

  if (backend === "driverkit") {
    if (!screenLocked) {
      await verifyFocus("pre-injection focus re-check");
    }
    const vhidPath = exec.target.vhidHelperPath ?? "/usr/local/bin/t3nokvm-vhid";
    const res = await exec.execShell(
      `sudo -n ${shellQuote(vhidPath)} type --enter`,
      { stdin: password, timeoutMs: 15000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`DriverKit brokered unlock failed: ${res.stderr.trim()}`);
    }
    return {
      backendUsed: "driverkit",
      action: "unlock-session",
      details: "Injected owner-brokered password + Return via DriverKit VirtualHID (secret redacted)",
      requestedBy: await requester,
    };
  }

  // Default: inject directly over native RFB (`screensharingd`) which attaches to LoginWindow & Lock Screen
  await exec.withRfb(async (client) => {
    await client.waitUntilInputWorks();
    if ((opts.wakeDisplay ?? true) && screenLocked) {
      await client.pressShortcut("shift");
      await new Promise((r) => setTimeout(r, 350));
    }
    if (!screenLocked) {
      await verifyFocus("pre-injection focus re-check");
    }
    await client.typeText(password, 25);
    await new Promise((r) => setTimeout(r, 120));
    await client.pressShortcut("return");
    if (screenLocked) {
      await client.confirmInput();
      await waitForUnlock();
    }
  });

  return {
    backendUsed: "rfb",
    action: "unlock-session",
    details: "Injected owner-brokered password + Return via native RFB screensharingd (secret redacted)",
    requestedBy: await requester,
    ...(screenLocked && relocksOnDisconnect(health)
      ? {
          warning:
            "The screen unlocked, but this Mac locks it again when t3nokvm disconnects. To stop that, run once: t3nokvm recover --restore-state (or mac_recover_services with disableRestoreMachineState: true).",
        }
      : {}),
  };
}

export async function manageVirtualDisplay(
  exec: TargetExecutor,
  action: "status" | "start" | "stop",
  opts: { width?: number; height?: number; hiDpi?: boolean } = {},
): Promise<{ ok: boolean; output: string }> {
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";
  if (action === "status") {
    const res = await exec.execShell(
      `pgrep -fl "t3nokvm-macos virtual-display" || true; system_profiler SPDisplaysDataType 2>/dev/null | grep -E "Display Type|Resolution|Main Display" || true`,
      { timeoutMs: 10000 },
    );
    return { ok: true, output: res.stdout.trim() || "No virtual display helper running." };
  }

  if (action === "stop") {
    const res = await exec.execShell(
      `pkill -f "t3nokvm-macos virtual-display" 2>/dev/null || true; echo stopped`,
      { timeoutMs: 6000 },
    );
    return { ok: true, output: res.stdout.trim() };
  }

  const w = opts.width ?? 1920;
  const h = opts.height ?? 1080;
  const hidpiFlag = opts.hiDpi === false ? "" : "--hidpi";
  const res = await exec.execShell(
    `if [ ! -x ${shellQuote(helperPath)} ]; then echo "MISSING_HELPER"; exit 1; fi; nohup ${shellQuote(helperPath)} virtual-display --width ${w} --height ${h} ${hidpiFlag} >/tmp/t3nokvm-virtual-display.log 2>&1 & sleep 1; pgrep -fl "t3nokvm-macos virtual-display"`,
    { timeoutMs: 10000 },
  );
  return {
    ok: res.exitCode === 0,
    output: (res.stdout + "\n" + res.stderr).trim(),
  };
}
