import { downscaleRgba } from "./png.js";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One screen of the remote desktop. */
export interface RemoteDisplay {
  /** Position in points, measured from the top-left corner of the whole desktop. */
  logical: Rect;
  /** Position in framebuffer pixels. Each screen is drawn at its own scale. */
  framebuffer: Rect;
}

const HEADER_BYTES = 20;
const DISPLAY_BYTES = 56;

/**
 * Parses the body of Apple's DisplayInfo2 pseudo-rectangle (encoding 1105, after its length field).
 * The layout is undocumented; it was read from screensharingd on macOS 15.7.4 on 2026-12-22 and
 * checked against CGDisplayBounds and real pointer positions. `displays` is empty when the body does
 * not match it, and callers then assume a single screen.
 */
export function parseDisplayInfo(body: Buffer): {
  width: number;
  height: number;
  displays: RemoteDisplay[];
} {
  if (body.length < HEADER_BYTES) {
    throw new Error(`RFB display info is too short: ${body.length} bytes.`);
  }
  const width = body.readUInt16BE(6);
  const height = body.readUInt16BE(8);
  const count = body.readUInt16BE(18);
  if (body.length !== HEADER_BYTES + count * DISPLAY_BYTES) return { width, height, displays: [] };

  const displays: RemoteDisplay[] = [];
  for (let i = 0; i < count; i++) {
    const at = HEADER_BYTES + i * DISPLAY_BYTES + 20;
    const [top, left, bottom, right] = [0, 2, 4, 6].map((o) => body.readInt16BE(at + o)) as Edges;
    const [fbTop, fbLeft, fbBottom, fbRight] = [8, 10, 12, 14].map((o) =>
      body.readUInt16BE(at + o),
    ) as Edges;
    if (right <= left || bottom <= top || fbRight <= fbLeft || fbBottom <= fbTop) {
      return { width, height, displays: [] };
    }
    if (fbRight > width || fbBottom > height) return { width, height, displays: [] };
    displays.push({
      logical: { x: left, y: top, width: right - left, height: bottom - top },
      framebuffer: { x: fbLeft, y: fbTop, width: fbRight - fbLeft, height: fbBottom - fbTop },
    });
  }
  const originX = Math.min(...displays.map((d) => d.logical.x));
  const originY = Math.min(...displays.map((d) => d.logical.y));
  for (const { logical } of displays) {
    logical.x -= originX;
    logical.y -= originY;
  }
  return { width, height, displays };
}

type Edges = [number, number, number, number];

export function logicalDesktopSize(displays: RemoteDisplay[]): { width: number; height: number } {
  return {
    width: Math.max(...displays.map(({ logical }) => logical.x + logical.width)),
    height: Math.max(...displays.map(({ logical }) => logical.y + logical.height)),
  };
}

/** The parts of `area` that `covered` does not include. */
export function subtractRect(area: Rect, covered: Rect): Rect[] {
  const left = Math.max(area.x, covered.x);
  const top = Math.max(area.y, covered.y);
  const right = Math.min(area.x + area.width, covered.x + covered.width);
  const bottom = Math.min(area.y + area.height, covered.y + covered.height);
  if (left >= right || top >= bottom) return [area];
  return [
    { x: area.x, y: area.y, width: area.width, height: top - area.y },
    { x: area.x, y: bottom, width: area.width, height: area.y + area.height - bottom },
    { x: area.x, y: top, width: left - area.x, height: bottom - top },
    { x: right, y: top, width: area.x + area.width - right, height: bottom - top },
  ].filter((r) => r.width > 0 && r.height > 0);
}

/** Maps a point on the desktop to framebuffer pixels. A point between screens goes to the nearest one. */
export function toFramebufferPoint(
  displays: RemoteDisplay[],
  x: number,
  y: number,
): { x: number; y: number } {
  const distance = ({ logical: r }: RemoteDisplay) =>
    Math.hypot(
      Math.max(r.x - x, 0, x - (r.x + r.width - 1)),
      Math.max(r.y - y, 0, y - (r.y + r.height - 1)),
    );
  const { logical, framebuffer } = displays.reduce((best, d) =>
    distance(d) < distance(best) ? d : best,
  );
  const map = (value: number, from: number, size: number, to: number, pixels: number) =>
    to + Math.max(0, Math.min(pixels - 1, Math.round(((value - from) * pixels) / size)));
  return {
    x: map(x, logical.x, logical.width, framebuffer.x, framebuffer.width),
    y: map(y, logical.y, logical.height, framebuffer.y, framebuffer.height),
  };
}

/** Draws every screen at its logical size and position, so image pixels are desktop points. */
export function composeLogicalDesktop(
  rgba: Buffer,
  fbWidth: number,
  displays: RemoteDisplay[],
): { rgba: Buffer; width: number; height: number } {
  const { width, height } = logicalDesktopSize(displays);
  const out = Buffer.alloc(width * height * 4);
  for (const { logical, framebuffer: fb } of displays) {
    const screen = Buffer.allocUnsafeSlow(fb.width * fb.height * 4);
    copyRows(rgba, fbWidth, fb.x, fb.y, screen, fb.width, 0, 0, fb.width, fb.height);
    const scaled = downscaleRgba(screen, fb.width, fb.height, logical.width, logical.height);
    copyRows(scaled, logical.width, 0, 0, out, width, logical.x, logical.y, logical.width, logical.height);
  }
  return { rgba: out, width, height };
}

function copyRows(
  src: Buffer,
  srcWidth: number,
  srcX: number,
  srcY: number,
  dst: Buffer,
  dstWidth: number,
  dstX: number,
  dstY: number,
  width: number,
  height: number,
): void {
  for (let row = 0; row < height; row++) {
    const from = ((srcY + row) * srcWidth + srcX) * 4;
    src.copy(dst, ((dstY + row) * dstWidth + dstX) * 4, from, from + width * 4);
  }
}
