import { shellQuote, type TargetExecutor } from "../transport/target.js";

const TIS_JXA = `
ObjC.import("Carbon");
ObjC.bindFunction("TISGetInputSourceProperty", ["@", ["@", "@"]]);
ObjC.bindFunction("TISCopyCurrentKeyboardInputSource", ["@", []]);
ObjC.bindFunction("TISCopyCurrentASCIICapableKeyboardLayoutInputSource", ["@", []]);
ObjC.bindFunction("TISCreateInputSourceList", ["@", ["@", "bool"]]);
ObjC.bindFunction("TISSelectInputSource", ["int", ["@"]]);
const get = (source, key) => ObjC.unwrap($.TISGetInputSourceProperty(source, $("TISPropertyInputSource" + key)));
`;

/** Selects an English-capable layout if needed and prints the ID of the input source it replaced. */
const SELECT_ASCII_JXA = `${TIS_JXA}
const current = $.TISCopyCurrentKeyboardInputSource();
if (get(current, "Type") === "TISTypeKeyboardLayout" && get(current, "IsASCIICapable")) "";
else {
  $.TISSelectInputSource($.TISCopyCurrentASCIICapableKeyboardLayoutInputSource());
  delay(0.1);
  get(current, "ID");
}
`;

const RESTORE_JXA = `${TIS_JXA}
function run([id]) {
  const sources = $.TISCreateInputSourceList($(), false);
  for (let i = 0; i < sources.count; i++) {
    const source = sources.objectAtIndex(i);
    if (get(source, "ID") === id) return $.TISSelectInputSource(source);
  }
}
`;

/** Keys that Screen Sharing delivers as Control shortcuts when the layout is not English-capable. */
export const LAYOUT_DEPENDENT_KEYS = /[',./0;=`]/;

/**
 * Runs `type` with an English-capable keyboard layout and then restores the user's input source.
 *
 * With an Arabic layout the keys in `LAYOUT_DEPENDENT_KEYS` are lost (measured on macOS 15.7.4 on
 * 2026-12-22). With an English layout every character arrives, Arabic included. When the layout cannot be read, for example at the
 * login window, the text is typed as is.
 */
export async function withAsciiLayout<T>(exec: TargetExecutor, type: () => Promise<T>): Promise<T> {
  const osascript = (script: string, arg = "") =>
    exec.execShell(`/usr/bin/osascript -l JavaScript -e ${shellQuote(script)} ${arg}`, {
      timeoutMs: 6000,
    });
  const selected = await osascript(SELECT_ASCII_JXA).catch(() => null);
  const previous = selected?.exitCode === 0 ? selected.stdout.trim() : "";
  try {
    return await type();
  } finally {
    if (previous) await osascript(RESTORE_JXA, shellQuote(previous));
  }
}
