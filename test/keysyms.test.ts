import { describe, expect, it } from "vitest";
import { charToKeysym, keyNameToKeysym, parseShortcut } from "../src/rfb/keysyms.js";

describe("RFB X11 Keysym mapping", () => {
  it("maps macOS modifiers and named keys", () => {
    expect(parseShortcut("cmd+space")).toEqual([0xffeb, 0x0020]);
    expect(parseShortcut("ctrl+shift+escape")).toEqual([0xffe3, 0xffe1, 0xff1b]);
    expect(keyNameToKeysym("Return")).toBe(0xff0d);
  });

  it("maps option and cmd to the keysyms macOS Screen Sharing reads as those keys", () => {
    expect(parseShortcut("option+a")).toEqual([0xffe7, 0x61]);
    expect(parseShortcut("alt_r+a")).toEqual([0xffe8, 0x61]);
    expect(parseShortcut("command+a")).toEqual([0xffeb, 0x61]);
  });

  it("maps ASCII and newline characters", () => {
    expect(charToKeysym("A")).toBe(0x41);
    expect(charToKeysym("\n")).toBe(0xff0d);
    expect(charToKeysym("\t")).toBe(0xff09);
  });
});
