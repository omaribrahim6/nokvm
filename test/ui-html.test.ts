import { describe, expect, it } from "vitest";
import { renderHtml } from "../src/ui/html.js";

describe("Web KVM console HTML", () => {
  const html = renderHtml("mac");

  it("ships a syntactically valid inline script", () => {
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(() => new Function(script)).not.toThrow();
    }
  });

  it("uses Pointer Events with touch-action none so phones can drive the screen", () => {
    expect(html).toContain("touch-action: none");
    expect(html).toContain("'pointerdown'");
    expect(html).toContain("setPointerCapture");
    expect(html).not.toMatch(/'mouse(down|up|move)'/);
  });

  it("dims the frozen frame and blocks input while the stream is offline", () => {
    expect(html).toContain("#canvasWrap.offline #screen");
    expect(html).toContain("wrap.classList.toggle('offline', !isLive)");
  });

  it("marks action buttons busy to prevent double submits", () => {
    expect(html).toContain(`onclick="api('/api/unlock-session', {}, this)"`);
    expect(html).toContain("trigger.setAttribute('aria-busy', 'true')");
  });

  it("clamps pointer coordinates to the frame", () => {
    expect(html).toContain("Math.min(frameWidth - 1,");
    expect(html).toContain("Math.min(frameHeight - 1,");
  });

  it("renders frames and dirty-rect patches onto a canvas via createImageBitmap with Image fallback", () => {
    expect(html).toContain('<canvas id="screen"');
    expect(html).toContain('aria-label="macOS live RFB stream"');
    expect(html).toContain("addEventListener('patch'");
    expect(html).toContain("createImageBitmap");
    expect(html).toContain("ctx.drawImage(bmp, p.x, p.y)");
    expect(html).toContain("data-loaded");
  });
});

function inlineScript(html: string): string {
  return [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).join("\n");
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`Could not find ${start} .. ${end}`);
  return source.slice(from, to);
}

function extractFunction(source: string, header: string): string {
  const start = source.indexOf(header);
  if (start < 0) throw new Error(`Could not find ${header}`);
  let depth = 0;
  for (let i = source.indexOf(") {", start) + 2; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unbalanced braces after ${header}`);
}

type Handler = (ev: Record<string, unknown>) => void;
type SentEvent = { type: string; mask?: number; key?: string; down?: boolean; deltaY?: number };

/** Runs the console's real input code against stub elements, with fetch responses released by hand. */
function inputHarness() {
  const script = inlineScript(renderHtml("mac"));
  const segment = between(script, "function maskFromButtons", "function releaseInputsKeepalive");
  const element = () => {
    const handlers: Record<string, Handler> = {};
    return {
      handlers,
      addEventListener: (type: string, fn: Handler) => (handlers[type] = fn),
      setPointerCapture: () => {},
      focus: () => {},
    };
  };
  const canvas = element();
  const wrap = element();
  const batches: SentEvent[][] = [];
  const pending: Array<(res: { ok: boolean; status: number }) => void> = [];
  const fetchStub = (url: string, init: { body: string }) => {
    expect(url).toBe("/api/input");
    batches.push((JSON.parse(init.body) as { events: SentEvent[] }).events);
    return new Promise((resolve) => pending.push(resolve));
  };
  const make = new Function(
    "canvas",
    "wrap",
    "fetch",
    `let frameWidth = 100, frameHeight = 100, live = true, killed = false, pointerMask = 0, lastMoveSent = 0;
     let inputQueue = [], inputInFlight = false;
     const heldKeys = new Map();
     function toCoords() { return { x: 1, y: 1 }; }
     function setToast() {}
     ${segment}
     return { mask: () => pointerMask };`,
  );
  const state = make(canvas, wrap, fetchStub) as { mask: () => number };
  const respond = async (ok = true) => {
    pending.shift()!({ ok, status: ok ? 200 : 500 });
    await new Promise((r) => setImmediate(r));
  };
  return {
    batches,
    state,
    inFlight: () => pending.length,
    respond,
    pointer: (type: string, buttons: number) =>
      canvas.handlers[type]!({ buttons, pointerId: 1, preventDefault: () => {} }),
    wheel: (deltaY: number) => canvas.handlers["wheel"]!({ deltaY, preventDefault: () => {} }),
    key: (type: "keydown" | "keyup", code: string, key: string) =>
      wrap.handlers[type]!({ code, key, preventDefault: () => {} }),
    /** Every event delivered so far, after letting all requests succeed. */
    delivered: async () => {
      while (pending.length) await respond();
      return batches.flat();
    },
  };
}

describe("Web KVM console pointer buttons", () => {
  const masks = (events: SentEvent[]) => events.map((e) => e.mask);

  it("maps ev.buttons to the VNC mask (left 1, middle 2, right 4)", async () => {
    const h = inputHarness();
    h.pointer("pointerdown", 4);
    h.pointer("pointerup", 0);
    h.pointer("pointerdown", 2);
    expect(masks(await h.delivered())).toEqual([2, 0, 4]);
  });

  it("tracks chorded buttons pressed and released during a move so none stick", async () => {
    const h = inputHarness();
    h.pointer("pointerdown", 1);
    h.pointer("pointermove", 3);
    h.pointer("pointermove", 1);
    h.pointer("pointerup", 0);
    expect(masks(await h.delivered())).toEqual([1, 5, 1, 0]);
    expect(h.state.mask()).toBe(0);
  });

  it("releases held inputs when pointer capture is lost mid-press, and not after a normal click", async () => {
    const h = inputHarness();
    h.pointer("pointerdown", 1);
    h.pointer("pointerup", 0);
    h.pointer("lostpointercapture", 0);
    expect((await h.delivered()).some((e) => e.type === "release")).toBe(false);
    h.pointer("pointerdown", 1);
    h.pointer("lostpointercapture", 1);
    expect((await h.delivered()).at(-1)).toEqual({ type: "release" });
    expect(h.state.mask()).toBe(0);
  });
});

describe("Web KVM console input ordering", () => {
  const keys = (events: SentEvent[]) => events.map((e) => `${e.key}${e.down ? "+" : "-"}`);

  it("keeps one request in flight and delivers events typed meanwhile in order", async () => {
    const h = inputHarness();
    h.key("keydown", "KeyA", "a");
    h.key("keyup", "KeyA", "a");
    h.key("keydown", "KeyB", "b");
    h.key("keyup", "KeyB", "b");
    expect(h.inFlight()).toBe(1);
    expect(keys(h.batches.flat())).toEqual(["a+"]);
    await h.respond();
    expect(h.inFlight()).toBe(1);
    expect(keys(await h.delivered())).toEqual(["a+", "a-", "b+", "b-"]);
    expect(h.batches).toHaveLength(2);
  });

  it("merges wheel events that pile up behind a slow request", async () => {
    const h = inputHarness();
    h.wheel(100);
    for (let i = 0; i < 30; i++) h.wheel(100);
    const events = await h.delivered();
    expect(events.map((e) => e.deltaY)).toEqual([3, 20]);
  });

  it("releases the key that went down when Shift is let go first", async () => {
    const h = inputHarness();
    h.key("keydown", "ShiftLeft", "Shift");
    h.key("keydown", "KeyA", "A");
    h.key("keyup", "ShiftLeft", "Shift");
    h.key("keyup", "KeyA", "a");
    expect(keys(await h.delivered())).toEqual(["Shift+", "A+", "Shift-", "A-"]);
  });

  it("releases shortcut keys on Command keyup, since macOS browsers never report their keyup", async () => {
    const h = inputHarness();
    h.key("keydown", "MetaLeft", "Meta");
    h.key("keydown", "KeyC", "c");
    h.key("keyup", "MetaLeft", "Meta");
    expect(keys(await h.delivered())).toEqual(["Meta+", "c+", "c-", "Meta-"]);
  });

  it("drops the backlog after a failed request and accepts new input", async () => {
    const h = inputHarness();
    h.key("keydown", "KeyA", "a");
    h.key("keyup", "KeyA", "a");
    await h.respond(false);
    expect(h.inFlight()).toBe(0);
    h.key("keydown", "KeyB", "b");
    expect(h.inFlight()).toBe(1);
  });
});

describe("Web KVM console text send", () => {
  it("ignores a second send while /api/type is in flight and re-enables afterwards", async () => {
    const script = inlineScript(renderHtml("mac"));
    const api = extractFunction(script, "async function api(");
    const send = extractFunction(script, "async function sendTypedText(");
    const button = {
      attrs: {} as Record<string, string>,
      disabled: false,
      getAttribute(name: string) {
        return this.attrs[name] ?? null;
      },
      setAttribute(name: string, value: string) {
        this.attrs[name] = value;
      },
      removeAttribute(name: string) {
        delete this.attrs[name];
      },
    };
    const input = { value: "hello" };
    let resolveFetch!: (v: unknown) => void;
    let fetchCalls = 0;
    const fetchStub = () => {
      fetchCalls++;
      return new Promise((r) => (resolveFetch = r));
    };
    const byId = (id: string) => (id === "textInput" ? input : id === "sendTextBtn" ? button : null);
    const make = new Function(
      "fetch",
      "byId",
      `let expiries = [];
       function setToast() {} function refreshStatus() {} function renderLeases() {} function setKilled() {}
       ${api}
       ${send}
       return sendTypedText;`,
    );
    const sendTypedText = make(fetchStub, byId) as () => Promise<void>;

    const first = sendTypedText();
    await sendTypedText();
    expect(fetchCalls).toBe(1);
    expect(button.disabled).toBe(true);

    resolveFetch({ ok: true, json: async () => ({ ok: true }) });
    await first;
    expect(input.value).toBe("");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBeNull();
  });
});
