import { endianness } from "node:os";
import * as zlib from "node:zlib";

const { deflate, deflateSync } = zlib;
const nativeCrc32 = (zlib as { crc32?: (buf: Uint8Array) => number }).crc32;

const IS_LITTLE_ENDIAN = endianness() === "LE";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IEND_CHUNK = Buffer.from([
  0x00, 0x00, 0x00, 0x00,
  0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);
const IHDR_TAG = Buffer.from("IHDR", "ascii");
const IDAT_TAG = Buffer.from("IDAT", "ascii");

const HAS_NATIVE_CRC32 = typeof nativeCrc32 === "function";

const CRC_TABLE = new Uint32Array(256);
if (!HAS_NATIVE_CRC32) {
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC_TABLE[n] = c >>> 0;
  }
}

function computeCrc32(buf: Uint8Array): number {
  if (HAS_NATIVE_CRC32) {
    return nativeCrc32(buf) >>> 0;
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface PngEncodeOptions {
  /**
   * When true, strips the alpha byte and encodes as 24-bit RGB (PNG color type 2)
   * with Up scanline filtering by default (25% smaller raw scanlines and faster/tighter compression
   * for opaque desktop framebuffers). Defaults to false (32-bit RGBA, color type 6).
   */
  opaque?: boolean;
  /** Scanline filter: "none" (default for RGBA) or "up" (default for opaque RGB). */
  filter?: "none" | "up";
  /** Zlib deflate compression level (0-9). Defaults to 3 (or 2 for opaque RGB). */
  level?: number;
}

function validateRectArgs(
  rgbaLength: number,
  srcWidth: number,
  srcHeight: number,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (!Number.isInteger(srcWidth) || !Number.isInteger(srcHeight) || srcWidth < 1 || srcHeight < 1) {
    throw new Error(`Invalid source dimensions: ${srcWidth}x${srcHeight}`);
  }
  if (rgbaLength !== srcWidth * srcHeight * 4) {
    throw new Error(
      `RGBA buffer size mismatch: expected ${srcWidth * srcHeight * 4}, got ${rgbaLength}`,
    );
  }
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    x < 0 ||
    y < 0 ||
    width < 1 ||
    height < 1 ||
    x + width > srcWidth ||
    y + height > srcHeight
  ) {
    throw new Error(
      `PNG rect out of bounds: x=${x}, y=${y}, w=${width}, h=${height}, source=${srcWidth}x${srcHeight}`,
    );
  }
}

function buildScanlinesFromRect(
  rgba: Uint8Array,
  srcWidth: number,
  x: number,
  y: number,
  width: number,
  height: number,
  opaque: boolean,
  filter: "none" | "up",
): Buffer {
  const srcStride = srcWidth * 4;
  const xByteOffset = x * 4;

  if (opaque) {
    const rowBytes = width * 3;

    if (filter === "up") {
      // Fast 4-pixel unrolled Uint32Array + zero-skip path on aligned little-endian buffers:
      // zero-init via Buffer.alloc (fast C++ memset) lets identical vertical pixels skip all writes.
      if (IS_LITTLE_ENDIAN && (rgba.byteOffset & 3) === 0 && (rgba.byteLength & 3) === 0) {
        const rawScanlines = Buffer.alloc((rowBytes + 1) * height);
        const out = new Uint8Array(
          rawScanlines.buffer,
          rawScanlines.byteOffset,
          rawScanlines.byteLength,
        );
        const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2);
        let dst = 0;

        // Row 0 uses filter 0 (None) since prior row is virtual zeros
        out[dst++] = 0;
        let p0 = y * srcWidth + x;
        const row0End = p0 + width;
        while (p0 < row0End) {
          const c = u32[p0++]!;
          out[dst] = c;
          out[dst + 1] = c >>> 8;
          out[dst + 2] = c >>> 16;
          dst += 3;
        }

        // Rows 1..height-1 use filter 2 (Up): byte - priorRowByte (mod 256)
        for (let row = 1; row < height; row++) {
          out[dst++] = 2;
          let p = (y + row) * srcWidth + x;
          let pp = p - srcWidth;
          const end = p + width;
          const end4 = end - 3;
          while (p < end4) {
            const c0 = u32[p]!;
            const pr0 = u32[pp]!;
            const c1 = u32[p + 1]!;
            const pr1 = u32[pp + 1]!;
            const c2 = u32[p + 2]!;
            const pr2 = u32[pp + 2]!;
            const c3 = u32[p + 3]!;
            const pr3 = u32[pp + 3]!;
            if (((c0 ^ pr0) | (c1 ^ pr1) | (c2 ^ pr2) | (c3 ^ pr3)) !== 0) {
              out[dst] = c0 - pr0;
              out[dst + 1] = (c0 >>> 8) - (pr0 >>> 8);
              out[dst + 2] = (c0 >>> 16) - (pr0 >>> 16);
              out[dst + 3] = c1 - pr1;
              out[dst + 4] = (c1 >>> 8) - (pr1 >>> 8);
              out[dst + 5] = (c1 >>> 16) - (pr1 >>> 16);
              out[dst + 6] = c2 - pr2;
              out[dst + 7] = (c2 >>> 8) - (pr2 >>> 8);
              out[dst + 8] = (c2 >>> 16) - (pr2 >>> 16);
              out[dst + 9] = c3 - pr3;
              out[dst + 10] = (c3 >>> 8) - (pr3 >>> 8);
              out[dst + 11] = (c3 >>> 16) - (pr3 >>> 16);
            }
            dst += 12;
            p += 4;
            pp += 4;
          }
          while (p < end) {
            const c = u32[p++]!;
            const pr = u32[pp++]!;
            if (c !== pr) {
              out[dst] = c - pr;
              out[dst + 1] = (c >>> 8) - (pr >>> 8);
              out[dst + 2] = (c >>> 16) - (pr >>> 16);
            }
            dst += 3;
          }
        }
        return rawScanlines;
      }

      // Unaligned / big-endian fallback
      const rawScanlines = Buffer.allocUnsafe((rowBytes + 1) * height);
      const out = new Uint8Array(
        rawScanlines.buffer,
        rawScanlines.byteOffset,
        rawScanlines.byteLength,
      );
      const srcView = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
      let dst = 0;

      out[dst++] = 0;
      let src = y * srcStride + xByteOffset;
      const row0End = src + width * 4;
      while (src < row0End) {
        out[dst] = srcView[src]!;
        out[dst + 1] = srcView[src + 1]!;
        out[dst + 2] = srcView[src + 2]!;
        dst += 3;
        src += 4;
      }

      for (let row = 1; row < height; row++) {
        out[dst++] = 2;
        let cur = (y + row) * srcStride + xByteOffset;
        let prev = cur - srcStride;
        const curEnd = cur + width * 4;
        while (cur < curEnd) {
          out[dst] = srcView[cur]! - srcView[prev]!;
          out[dst + 1] = srcView[cur + 1]! - srcView[prev + 1]!;
          out[dst + 2] = srcView[cur + 2]! - srcView[prev + 2]!;
          dst += 3;
          cur += 4;
          prev += 4;
        }
      }
      return rawScanlines;
    }

    // Opaque RGB with filter 0 (None)
    const rawScanlines = Buffer.allocUnsafe((rowBytes + 1) * height);
    const out = new Uint8Array(
      rawScanlines.buffer,
      rawScanlines.byteOffset,
      rawScanlines.byteLength,
    );
    const srcView = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    let dst = 0;
    for (let row = 0; row < height; row++) {
      out[dst++] = 0;
      let src = (y + row) * srcStride + xByteOffset;
      const srcEnd = src + width * 4;
      while (src < srcEnd) {
        out[dst] = srcView[src]!;
        out[dst + 1] = srcView[src + 1]!;
        out[dst + 2] = srcView[src + 2]!;
        dst += 3;
        src += 4;
      }
    }
    return rawScanlines;
  }

  // 32-bit RGBA (color type 6)
  const rowBytes = width * 4;
  const rawScanlines = Buffer.allocUnsafe((rowBytes + 1) * height);

  if (filter === "up") {
    let dst = 0;
    rawScanlines[dst++] = 0;
    const row0Start = y * srcStride + xByteOffset;
    if (Buffer.isBuffer(rgba)) {
      rgba.copy(rawScanlines, dst, row0Start, row0Start + rowBytes);
    } else {
      rawScanlines.set(rgba.subarray(row0Start, row0Start + rowBytes), dst);
    }
    dst += rowBytes;

    for (let row = 1; row < height; row++) {
      rawScanlines[dst++] = 2;
      let cur = (y + row) * srcStride + xByteOffset;
      let prev = cur - srcStride;
      const curEnd = cur + rowBytes;
      while (cur < curEnd) {
        rawScanlines[dst++] = (rgba[cur++]! - rgba[prev++]!) & 0xff;
      }
    }
    return rawScanlines;
  }

  // RGBA with filter 0 (None)
  const isBuf = Buffer.isBuffer(rgba);
  for (let row = 0; row < height; row++) {
    const destRow = row * (rowBytes + 1);
    rawScanlines[destRow] = 0;
    const srcStart = (y + row) * srcStride + xByteOffset;
    if (isBuf) {
      rgba.copy(rawScanlines, destRow + 1, srcStart, srcStart + rowBytes);
    } else {
      rawScanlines.set(rgba.subarray(srcStart, srcStart + rowBytes), destRow + 1);
    }
  }
  return rawScanlines;
}

function assemblePng(width: number, height: number, colorType: number, compressed: Buffer): Buffer {
  const idatLen = compressed.length;
  // 8 (sig) + 25 (IHDR: 4 len + 4 type + 13 data + 4 crc) + (12 + idatLen) (IDAT) + 12 (IEND)
  const totalLen = 8 + 25 + 12 + idatLen + 12;
  const out = Buffer.allocUnsafe(totalLen);

  // PNG signature (bytes 0..7)
  PNG_SIGNATURE.copy(out, 0);

  // IHDR chunk (bytes 8..32)
  out.writeUInt32BE(13, 8);
  IHDR_TAG.copy(out, 12);
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  out[24] = 8; // bit depth
  out[25] = colorType; // 6 = RGBA, 2 = RGB
  out[26] = 0; // compression
  out[27] = 0; // filter
  out[28] = 0; // interlace
  out.writeUInt32BE(computeCrc32(out.subarray(12, 29)), 29);

  // IDAT chunk (bytes 33..45+idatLen)
  out.writeUInt32BE(idatLen, 33);
  IDAT_TAG.copy(out, 37);
  compressed.copy(out, 41);
  const idatEnd = 41 + idatLen;
  out.writeUInt32BE(computeCrc32(out.subarray(37, idatEnd)), idatEnd);

  // IEND chunk (last 12 bytes)
  IEND_CHUNK.copy(out, idatEnd + 4);
  return out;
}

function resolveOptions(options?: PngEncodeOptions): {
  opaque: boolean;
  filter: "none" | "up";
  level: number;
  colorType: number;
} {
  const opaque = options?.opaque ?? false;
  const filter = options?.filter ?? (opaque ? "up" : "none");
  const level = options?.level ?? (opaque ? 2 : 3);
  const colorType = opaque ? 2 : 6;
  return { opaque, filter, level, colorType };
}

export function encodeRgbaToPng(
  rgba: Uint8Array,
  width: number,
  height: number,
  options?: PngEncodeOptions,
): Buffer {
  validateRectArgs(rgba.length, width, height, 0, 0, width, height);
  const { opaque, filter, level, colorType } = resolveOptions(options);
  const rawScanlines = buildScanlinesFromRect(rgba, width, 0, 0, width, height, opaque, filter);
  const compressed = deflateSync(rawScanlines, { level });
  return assemblePng(width, height, colorType, compressed);
}

/**
 * Encodes an RGBA buffer to PNG without blocking the Node.js event loop:
 * scanline packing runs synchronously (snapshotting pixels immediately so callers may safely
 * mutate the source buffer afterwards), while zlib deflate executes on the libuv worker thread.
 */
export function encodeRgbaToPngAsync(
  rgba: Uint8Array,
  width: number,
  height: number,
  options?: PngEncodeOptions,
): Promise<Buffer> {
  return encodeRgbaRectToPngAsync(rgba, width, height, 0, 0, width, height, options);
}

/**
 * Encodes a sub-rectangle directly out of an RGBA framebuffer without copying the full framebuffer.
 * Scanlines are extracted synchronously before offloading deflate to the libuv worker thread.
 */
export function encodeRgbaRectToPngAsync(
  rgba: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  x: number,
  y: number,
  width: number,
  height: number,
  options?: PngEncodeOptions,
): Promise<Buffer> {
  validateRectArgs(rgba.length, srcWidth, srcHeight, x, y, width, height);
  const { opaque, filter, level, colorType } = resolveOptions(options);
  const rawScanlines = buildScanlinesFromRect(rgba, srcWidth, x, y, width, height, opaque, filter);

  return new Promise<Buffer>((resolve, reject) => {
    deflate(rawScanlines, { level }, (err, compressed) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(assemblePng(width, height, colorType, compressed));
    });
  });
}

/** Area-average downscale of an RGBA buffer to any smaller size. */
export function downscaleRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  outWidth: number,
  outHeight: number,
): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new Error(`RGBA buffer size mismatch: expected ${width * height * 4}, got ${rgba.length}`);
  }
  if (!Number.isInteger(outWidth) || !Number.isInteger(outHeight) || outWidth < 1 || outHeight < 1) {
    throw new Error(`Invalid downscale target ${outWidth}x${outHeight}`);
  }
  if (outWidth > width || outHeight > height) {
    throw new Error(`Downscale target ${outWidth}x${outHeight} exceeds source ${width}x${height}`);
  }

  // Exact integer 2x box filter fast path (Retina 2x -> logical 1x).
  // (sum + 2) >>> 2 is bit-exact with Math.round(sum / 4) for all sum in [0..1020].
  if (outWidth * 2 === width && outHeight * 2 === height) {
    const outBuf = Buffer.allocUnsafe(outWidth * outHeight * 4);
    if ((rgba.byteOffset & 3) === 0 && (outBuf.byteOffset & 3) === 0) {
      // SWAR 32-bit 2x2 average: processes two channels in parallel per lane with zero overflow
      // (max lane sum = 4 * 255 + 2 = 1022 < 65536).
      const s32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
      const out32 = new Uint32Array(outBuf.buffer, outBuf.byteOffset, outWidth * outHeight);
      let o = 0;
      for (let oy = 0; oy < outHeight; oy++) {
        let r0 = oy * 2 * width;
        let r1 = r0 + width;
        for (let ox = 0; ox < outWidth; ox++) {
          const a = s32[r0]!;
          const b = s32[r0 + 1]!;
          const c = s32[r1]!;
          const d = s32[r1 + 1]!;
          const rb =
            (((a & 0x00ff00ff) +
              (b & 0x00ff00ff) +
              (c & 0x00ff00ff) +
              (d & 0x00ff00ff) +
              0x00020002) >>>
              2) &
            0x00ff00ff;
          const ga =
            ((((a >>> 8) & 0x00ff00ff) +
              ((b >>> 8) & 0x00ff00ff) +
              ((c >>> 8) & 0x00ff00ff) +
              ((d >>> 8) & 0x00ff00ff) +
              0x00020002) >>>
              2) &
            0x00ff00ff;
          out32[o++] = rb | (ga << 8);
          r0 += 2;
          r1 += 2;
        }
      }
      return outBuf;
    }

    const out = new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength);
    const src = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    const srcRowStride = width * 4;
    const srcPairStride = srcRowStride * 2;
    let o = 0;
    for (let oy = 0; oy < outHeight; oy++) {
      let r0 = oy * srcPairStride;
      let r1 = r0 + srcRowStride;
      for (let ox = 0; ox < outWidth; ox++) {
        out[o] = (src[r0]! + src[r0 + 4]! + src[r1]! + src[r1 + 4]! + 2) >>> 2;
        out[o + 1] = (src[r0 + 1]! + src[r0 + 5]! + src[r1 + 1]! + src[r1 + 5]! + 2) >>> 2;
        out[o + 2] = (src[r0 + 2]! + src[r0 + 6]! + src[r1 + 2]! + src[r1 + 6]! + 2) >>> 2;
        out[o + 3] = (src[r0 + 3]! + src[r0 + 7]! + src[r1 + 3]! + src[r1 + 7]! + 2) >>> 2;
        o += 4;
        r0 += 8;
        r1 += 8;
      }
    }
    return outBuf;
  }

  const out = Buffer.allocUnsafe(outWidth * outHeight * 4);
  const scaleX = width / outWidth;
  const scaleY = height / outHeight;
  const x0Table = new Int32Array(outWidth);
  const x1Table = new Int32Array(outWidth);
  for (let ox = 0; ox < outWidth; ox++) {
    const x0 = Math.floor(ox * scaleX);
    x0Table[ox] = x0;
    x1Table[ox] = Math.max(x0 + 1, Math.floor((ox + 1) * scaleX));
  }

  let o = 0;
  for (let oy = 0; oy < outHeight; oy++) {
    const y0 = Math.floor(oy * scaleY);
    const y1 = Math.max(y0 + 1, Math.floor((oy + 1) * scaleY));
    const ySpan = y1 - y0;
    for (let ox = 0; ox < outWidth; ox++) {
      const x0 = x0Table[ox]!;
      const x1 = x1Table[ox]!;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let y = y0; y < y1; y++) {
        let i = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, i += 4) {
          r += rgba[i]!;
          g += rgba[i + 1]!;
          b += rgba[i + 2]!;
          a += rgba[i + 3]!;
        }
      }
      const count = ySpan * (x1 - x0);
      out[o] = Math.round(r / count);
      out[o + 1] = Math.round(g / count);
      out[o + 2] = Math.round(b / count);
      out[o + 3] = Math.round(a / count);
      o += 4;
    }
  }
  return out;
}
