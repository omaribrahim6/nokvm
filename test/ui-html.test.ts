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

type Handler =(ev: Record<string, unknown>) => void;

function pointerHarness() {
  const script = inlineScript(renderHtml("mac"));
  const segment = between(script, "function maskFromButtons", "canvas.addEventListener('wheel'");
  const handlers: Record<string, Handler> = {};
  const sent: number[] = [];
  let releases = 0;
  const canvas = {
    addEventListener: (type: string, fn: Handler) => (handlers[type] = fn),
    setPointerCapture: () => {},
  };
  const fetchStub = (_url: string, init: { body: string }) => {
    sent.push((JSON.parse(init.body) as { mask: number }).mask);
    return Promise.resolve();
  };
  const make = new Function(
    "canvas",
    "wrap",
    "fetch",
    "onRelease",
    `let frameWidth = 100, frameHeight = 100, live = true, pointerMask = 0, lastMoveSent = 0;
     function toCoords() { return { x: 1, y: 1 }; }
     function releaseInputs() { pointerMask = 0; onRelease(); }
     ${segment}
     return { mask: () => pointerMask };`,
  );
  const state = make(canvas, { focus: () => {} }, fetchStub, () => releases++) as { mask: () => number };
  const fire = (type: string, buttons: number) =>
    handlers[type]!({ buttons, pointerId: 1, preventDefault: () => {} });
  return { fire, sent, state, releases: () => releases };
}

describe("Web KVM console pointer buttons", () => {
  it("maps ev.buttons to the VNC mask (left 1, middle 2, right 4)", () => {
    const h = pointerHarness();
    h.fire("pointerdown", 4);
    expect(h.sent).toEqual([2]);
    h.fire("pointerup", 0);
    h.fire("pointerdown", 2);
    expect(h.sent).toEqual([2, 0, 4]);
  });

  it("tracks chorded buttons pressed and released during a move so none stick", () => {
    const h = pointerHarness();
    h.fire("pointerdown", 1);
    h.fire("pointermove", 3);
    h.fire("pointermove", 1);
    h.fire("pointerup", 0);
    expect(h.sent).toEqual([1, 5, 1, 0]);
    expect(h.state.mask()).toBe(0);
  });

  it("releases held inputs when pointer capture is lost mid-press, and not after a normal click", () => {
    const h = pointerHarness();
    h.fire("pointerdown", 1);
    h.fire("pointerup", 0);
    h.fire("lostpointercapture", 0);
    expect(h.releases()).toBe(0);
    h.fire("pointerdown", 1);
    h.fire("lostpointercapture", 1);
    expect(h.releases()).toBe(1);
    expect(h.state.mask()).toBe(0);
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
