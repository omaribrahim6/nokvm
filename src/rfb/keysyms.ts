export const NAMED_KEYSYMS: Record<string, number> = {
  backspace: 0xff08,
  tab: 0xff09,
  return: 0xff0d,
  enter: 0xff0d,
  escape: 0xff1b,
  esc: 0xff1b,
  delete: 0xffff,
  home: 0xff50,
  left: 0xff51,
  up: 0xff52,
  right: 0xff53,
  down: 0xff54,
  pageup: 0xff55,
  pagedown: 0xff56,
  end: 0xff57,
  space: 0x0020,
  shift: 0xffe1,
  shift_l: 0xffe1,
  shift_r: 0xffe2,
  control: 0xffe3,
  ctrl: 0xffe3,
  ctrl_l: 0xffe3,
  ctrl_r: 0xffe4,
  // Measured on macOS 15.7.4 (2026-12-22): screensharingd maps Meta_L/R to Option and Super_L to Command.
  alt: 0xffe7,
  option: 0xffe7,
  alt_l: 0xffe7,
  alt_r: 0xffe8,
  meta: 0xffeb,
  cmd: 0xffeb,
  command: 0xffeb,
  super: 0xffeb,
  f1: 0xffbe,
  f2: 0xffbf,
  f3: 0xffc0,
  f4: 0xffc1,
  f5: 0xffc2,
  f6: 0xffc3,
  f7: 0xffc4,
  f8: 0xffc5,
  f9: 0xffc6,
  f10: 0xffc7,
  f11: 0xffc8,
  f12: 0xffc9,
};

const MAX_SHORTCUT_KEYS = 8;

function isRejectedControlCodePoint(code: number): boolean {
  if (code === 0x0a || code === 0x0d || code === 0x09) return false;
  return code < 0x20 || code === 0x7f;
}

export function keyNameToKeysym(name: string): number {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(NAMED_KEYSYMS, lower)) {
    return NAMED_KEYSYMS[lower]!;
  }
  const chars = [...trimmed];
  if (chars.length === 1) {
    const ch = chars[0]!;
    const code = ch.codePointAt(0);
    if (code === undefined) {
      throw new Error("Empty character");
    }
    if (isRejectedControlCodePoint(code)) {
      throw new Error(`Unsupported control character: 0x${code.toString(16)}`);
    }
    if (code >= 0x20 && code <= 0x7e) {
      return code;
    }
    // Unicode keysym convention per RFC 6143 / X11
    return 0x01000000 | code;
  }
  throw new Error(`Unsupported key name: "${name}"`);
}

export function charToKeysym(ch: string): number {
  if (ch === "\n" || ch === "\r") return 0xff0d;
  if (ch === "\t") return 0xff09;
  const code = ch.codePointAt(0);
  if (code === undefined) {
    throw new Error("Empty character");
  }
  if (isRejectedControlCodePoint(code)) {
    throw new Error(`Unsupported control character: 0x${code.toString(16)}`);
  }
  if (code >= 0x20 && code <= 0x7e) {
    return code;
  }
  return 0x01000000 | code;
}

export function parseShortcut(shortcut: string): number[] {
  const parts = shortcut
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid shortcut: "${shortcut}"`);
  }
  if (parts.length > MAX_SHORTCUT_KEYS) {
    throw new Error(`Shortcut may contain at most ${MAX_SHORTCUT_KEYS} keys.`);
  }
  return parts.map(keyNameToKeysym);
}
