import { shellQuote, type TargetExecutor } from "../transport/target.js";

const DESKTOP_ORIGIN_JXA = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
const screens = $.NSScreen.screens.js.map((s) =>
  $.CGDisplayBounds(ObjC.unwrap(s.deviceDescription.objectForKey("NSScreenNumber"))).origin);
Math.min(...screens.map((o) => o.x)) + " " + Math.min(...screens.map((o) => o.y));
`;

/**
 * Top-left corner of the whole desktop in global macOS coordinates, which start at the main screen.
 * It is negative when a screen sits to the left of or above the main one. t3nokvm's own coordinates
 * start at this corner, so they match screenshot pixels.
 */
export async function getDesktopOrigin(exec: TargetExecutor): Promise<{ x: number; y: number }> {
  const res = await exec.execShell(
    `/usr/bin/osascript -l JavaScript -e ${shellQuote(DESKTOP_ORIGIN_JXA)}`,
    { timeoutMs: 6000 },
  );
  const [x, y] = res.stdout.trim().split(/\s+/).map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`Could not read the Mac's screen layout: ${(res.stderr || res.stdout).trim()}`);
  }
  return { x: x!, y: y! };
}
