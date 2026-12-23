const paths = {
  unlock: "M6 10V7a5 5 0 0 1 9.9-1 M5 10h14q2 0 2 2v8q0 2-2 2H5q-2 0-2-2v-8q0-2 2-2Z M12 15v2",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  key: "M14 13a6 6 0 1 0-3-3L2 19v3h4v-3h3v-3h2Z M17 7h.01",
  shield: "M12 2 3.5 5.5v6c0 5 4 8.5 8.5 10.5 4.5-2 8.5-5.5 8.5-10.5v-6Z M8.5 12h7M12 8.5v7",
  revoke: "M5 5a10 10 0 1 1 14 14A10 10 0 0 1 5 5ZM5 5l14 14",
  stop: "M8 2h8l6 6v8l-6 6H8l-6-6V8Z M9 9h6v6H9Z",
  panel: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM15 3v18",
  keyboard: "M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8",
  send: "M12 20V4m-7 7 7-7 7 7",
  release: "M4 12h16M4 16v3h16v-3M8 8l4-4 4 4",
  pull: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  push: "M12 15V3m-5 5 5-5 5 5M4 16v4h16v-4",
  display: "M4 3h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM8 21h8m-4 0v-4",
  power: "M12 2v10M6 5.5a9 9 0 1 0 12 0",
};

function icon(name: keyof typeof paths): string {
  return `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}

export function renderHtml(targetId: string): string {
  const target = targetId.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>t3nokvm console · ${target}</title>
  <style>
    :root {
      color-scheme: dark;
      --canvas: #0e0e0e;
      --chrome: #141414;
      --surface: #1a1a1a;
      --hover: #212121;
      --line: rgba(255, 255, 255, 0.08);
      --input: #1e1e1e;
      --text: #f5f5f5;
      --muted: #8e8e8e;
      --accent: #346bf1;
      --danger-bg: #301518;
      --danger: #ff747a;
      --warn-bg: #30230c;
      --warn: #ffc152;
      --ok: #22c55e;
      --mono: ui-monospace, "SFMono-Regular", Consolas, monospace;
    }
    @supports (color: oklch(0 0 0)) {
      :root {
        --chrome: oklch(0.1448 0 0);
        --surface: oklch(0.1776 0 0);
        --hover: oklch(0.1913 0 0);
        --input: oklch(0.235 0 0);
        --text: oklch(0.9702 0 0);
        --muted: oklch(0.6032 0 0);
        --accent: oklch(0.5709 0.2101 264);
        --danger-bg: oklch(0.229 0.049 17.6);
        --danger: oklch(0.702 0.189 22.2);
        --warn-bg: oklch(0.262 0.045 75.5);
        --warn: oklch(0.829 0.171 81);
      }
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      background: var(--canvas);
      color: var(--text);
      font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
      font-variant-numeric: tabular-nums;
      display: grid;
      height: 100vh;
      height: 100dvh;
      grid-template-rows: auto minmax(0, 1fr);
    }
    button, input, textarea { font: inherit; color: inherit; border: 0; }
    button, .row, header, .badge { display: flex; align-items: center; gap: 6px; }
    button {
      height: 30px;
      padding: 0 10px;
      justify-content: center;
      white-space: nowrap;
      cursor: pointer;
      border-radius: 8px;
      background: var(--surface);
      box-shadow: inset 0 0 0 1px var(--line);
      font-weight: 500;
    }
    button:hover { background: var(--hover); box-shadow: inset 0 0 0 1px #ffffff29; }
    button:active { filter: brightness(1.25); }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    svg, .dot { flex: none; }
    .icon { width: 30px; padding: 0; }
    .quiet { background: transparent; box-shadow: none; color: var(--muted); }
    .quiet:hover { color: var(--text); }
    .mono, time, kbd { font-family: var(--mono); font-size: 11px; }
    .badge {
      background: var(--surface);
      color: var(--muted);
      padding: 3px 7px;
      border-radius: 6px;
      font-size: 11px;
      white-space: nowrap;
    }
    .dot, .state::before {
      display: inline-block;
      content: "";
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--muted);
    }
    .state::before { margin-right: 6px; vertical-align: 1px; }
    .dot.ok, .ok::before { background: var(--ok); }
    .dot.warn, .warn::before { background: var(--warn); }
    .dot.danger, .danger::before { background: var(--danger); }
    header {
      height: 44px;
      padding: 0 12px;
      gap: 10px;
      background: var(--chrome);
      border-bottom: 1px solid var(--line);
    }
    .identity { flex: 1; min-width: 0; gap: 9px; }
    #statusDot { width: 7px; height: 7px; }
    .target, #streamState { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .target, h2 { font-size: 13px; font-weight: 600; letter-spacing: -0.02em; }
    #streamState { display: block; border-radius: 99px; max-width: 55%; }
    .group { gap: 0; }
    .group button { border-radius: 0; margin-left: -1px; }
    .group button:first-child { border-radius: 8px 0 0 8px; margin-left: 0; }
    .group button:last-child { border-radius: 0 8px 8px 0; }
    .group button:focus-visible { z-index: 1; }
    .group svg, .power svg { color: var(--muted); }
    .primary { background: var(--accent); color: white; border-radius: 99px; padding: 0 12px; }
    .primary:hover { background: var(--accent); filter: brightness(1.1); }
    #leaseBadge { gap: 3px; color: var(--text); padding: 0 0 0 8px; border-radius: 8px; }
    #killBtn { background: var(--danger-bg); color: var(--danger); }
    #killBtn:hover { filter: brightness(1.2); }
    #killBtn[aria-pressed=true] { background: #fb414a; color: #090909; font-weight: 600; }
    #toggle[aria-expanded=true] { background: var(--surface); color: var(--text); }

    main { display: flex; min-width: 0; min-height: 0; }
    .stage {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-width: 0;
      background: #0a0a0a;
      padding: 16px;
      gap: 16px;
    }
    #canvasWrap {
      position: relative;
      flex: 1;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      outline: none;
    }
    #screen {
      flex: none;
      max-width: 100%;
      max-height: 100%;
      width: auto;
      height: auto;
      border-radius: 10px;
      box-shadow: 0 0 0 1px var(--line), 0 6px 24px #0006;
      cursor: crosshair;
      user-select: none;
      -webkit-user-drag: none;
      touch-action: none;
    }
    #canvasWrap:focus #screen { outline: 2px solid var(--accent); outline-offset: 2px; }
    #screen:not([data-loaded]), #screen[data-loaded] + .waiting, #canvasWrap:not(:focus) .capture { display: none; }
    .waiting { gap: 8px; color: var(--muted); }
    #canvasWrap.offline #screen { opacity: 0.45; filter: grayscale(1); cursor: not-allowed; }
    #canvasWrap.offline .waiting {
      display: flex;
      position: absolute;
      padding: 8px 14px;
      border-radius: 99px;
      background: #111e;
      border: 1px solid var(--line);
      color: var(--text);
    }
    button[aria-busy="true"] { opacity: 0.6; cursor: progress; }
    .capture {
      position: absolute;
      bottom: 8px;
      right: 8px;
      background: #111e;
      color: #fff;
      border: 1px solid var(--line);
      border-radius: 99px;
      pointer-events: none;
    }
    .dock {
      position: relative;
      width: min(780px, 100%);
      align-self: center;
      padding: 8px;
      gap: 10px;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 12px;
      box-shadow: 0 3px 14px #0004;
    }
    .compose {
      flex: 1;
      min-width: 0;
      border-radius: 8px;
      padding: 2px 2px 2px 10px;
      background: var(--input);
      color: var(--muted);
    }
    .compose:focus-within { box-shadow: 0 0 0 1px var(--accent); }
    input { flex: 1; min-width: 0; background: none; color: var(--text); font-size: 13px; }
    input:focus-visible { outline: none; }
    ::placeholder { color: var(--muted); }
    .keys { gap: 5px; }
    .keys button { padding: 0 8px; min-width: 30px; background: var(--input); }
    .keys button:hover { filter: brightness(1.25); }
    kbd { font-size: 13px; }
    .release { padding: 0 6px; }
    #toast {
      position: absolute;
      left: 50%;
      bottom: calc(100% + 12px);
      transform: translateX(-50%);
      max-width: min(460px, 100%);
      width: max-content;
      overflow-wrap: anywhere;
      padding: 9px 14px;
      border-radius: 12px;
      background: var(--input);
      border: 1px solid var(--line);
      box-shadow: 0 3px 14px rgba(0,0,0,0.35);
      pointer-events: none;
    }
    #toast:empty { display: none; }
    #toast.danger { color: var(--danger); background: var(--danger-bg); }

    aside {
      flex: 0 0 304px;
      overflow-y: auto;
      background: var(--chrome);
      border-left: 1px solid var(--line);
      scrollbar-width: thin;
      scrollbar-color: #333 transparent;
    }
    section { padding: 14px 16px; overflow-wrap: anywhere; }
    section + section { border-top: 1px solid var(--line); }
    h2 { margin: 0 0 9px; }
    dt, time, #promptsBox, #auditBox:empty { color: var(--muted); }
    #promptsBox.active { background: var(--warn-bg); color: var(--warn); padding: 10px; border-radius: 8px; }
    #promptsBox div + div { margin-top: 8px; }
    dl { margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 6px 8px; align-items: center; }
    dd { margin: 0; text-align: right; min-width: 0; }
    dd .badge { display: inline-flex; color: var(--text); }
    textarea {
      display: block;
      width: 100%;
      min-height: 54px;
      margin-bottom: 8px;
      padding: 8px 10px;
      background: var(--input);
      border: 1px solid var(--line);
      border-radius: 8px;
      resize: vertical;
    }
    aside button { flex: 1; padding: 0 6px; gap: 4px; }
    .power { gap: 4px; }
    .power button { font-size: 11px; }
    .cap-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin-top: 10px; }
    .cap-item {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 5px 7px;
      border-radius: 7px;
      background: var(--surface);
      box-shadow: inset 0 0 0 1px var(--line);
      font-size: 11px;
      color: var(--text);
      cursor: pointer;
      user-select: none;
    }
    .cap-item:hover { background: var(--hover); }
    .cap-item input[type="checkbox"] {
      flex: none;
      width: 13px;
      height: 13px;
      margin: 0;
      accent-color: var(--accent);
      cursor: pointer;
    }
    .grant-controls { margin-top: 8px; gap: 6px; }
    .grant-ttl {
      width: 68px;
      flex: none;
      height: 30px;
      padding: 0 8px;
      border-radius: 8px;
      background: var(--input);
      box-shadow: inset 0 0 0 1px var(--line);
      color: var(--text);
      font-size: 12px;
      text-align: center;
    }
    .audit-row { display: grid; grid-template-columns: 1fr auto auto; gap: 8px; align-items: center; padding: 4px 0; }
    .audit-row span { color: var(--muted); font-size: 11px; }
    #auditBox:empty::before { content: "No recent activity"; }

    @media (max-width: 1050px) {
      .group span { display: none; }
      .group button { width: 34px; padding: 0; }
      .group svg { color: inherit; }
      .dock { flex-wrap: wrap; gap: 6px; }
      .compose { flex-basis: 260px; }
      .release { margin-left: auto; }
    }
    @media (max-width: 940px) {
      .compose { flex-basis: 100%; }
    }
    @media (max-width: 760px) {
      body { display: flex; flex-direction: column; }
      header { height: auto; padding: 6px 8px; flex-wrap: wrap; gap: 6px; }
      .identity { flex: 1 1 calc(100% - 36px); gap: 6px; }
      .group { order: 1; margin-right: auto; }
      .access { order: 2; }
      #killBtn { order: 3; }
      main { display: block; overflow-y: auto; flex: 1; }
      .stage { padding: 12px; gap: 12px; min-height: 100%; }
      main:has(aside:not([hidden])) .stage { min-height: 0; }
      #canvasWrap { flex: auto; min-height: 120px; }
      #screen { max-height: 65vh; }
      aside { border: 0; border-top: 1px solid var(--line); overflow: visible; }
      input, textarea { font-size: 16px; }
      .dock { gap: 8px; }
      .keys button, .release { height: 34px; }
      #toast { position: fixed; bottom: 12px; max-width: 90vw; z-index: 1; }
    }
    @media (max-width: 455px) {
      .group button { width: 30px; }
      #killBtn { width: 32px; padding: 0; }
      #killLabel, .primary svg { display: none; }
      .access { gap: 4px; }
      .primary { padding: 0 9px; }
      .keys { gap: 4px; }
      .release { padding: 0 4px; }
    }
  </style>
</head>
<body>
  <header>
    <div class="row identity">
      <span id="statusDot" class="dot"></span>
      <span class="badge">t3nokvm</span>
      <span class="target">${target}</span>
      <span class="badge mono" id="streamState">connecting</span>
    </div>
    <div class="row group" role="group" aria-label="Mac controls">
      <button title="Brokered Unlock" aria-label="Brokered Unlock" onclick="api('/api/unlock-session', {}, this)">${icon("unlock")}<span>Unlock</span></button>
      <button title="Heal pboard" aria-label="Heal pboard" onclick="api('/api/recover-pboard', {}, this)">${icon("pulse")}<span>Heal pboard</span></button>
      <button title="Unlock Keychain" aria-label="Unlock Keychain" onclick="api('/api/unlock-keychain', {}, this)">${icon("key")}<span>Keychain</span></button>
    </div>
    <div class="row access">
      <button class="primary" title="Grant a 15-minute protected-prompt lease" onclick="api('/api/grant', { capabilities: ['protected-prompt'], minutes: 15 }, this)">${icon("shield")}Grant Prompts 15m</button>
      <div id="leaseBadge" class="badge" hidden>
        <span id="countdown" title="Next lease expiry"></span>
        <button class="icon quiet" title="Revoke all leases" aria-label="Revoke all leases" onclick="api('/api/revoke', {}, this)">${icon("revoke")}</button>
      </div>
    </div>
    <button id="killBtn" title="KILL SWITCH" aria-label="Kill switch" aria-pressed="false" onclick="toggleKill(this)">
      ${icon("stop")}<span id="killLabel">Kill Switch</span>
    </button>
    <button class="icon quiet" id="toggle" title="Toggle inspector" aria-label="Toggle inspector" aria-controls="inspector" aria-expanded="true" onclick="toggleInspector()">${icon("panel")}</button>
  </header>

  <main>
    <div class="stage">
      <div id="canvasWrap" title="Click the display to capture the keyboard. Click outside to release.">
        <canvas id="screen" role="img" aria-label="macOS live RFB stream"></canvas>
        <div class="row waiting">${icon("display")}<span id="waiting">Connecting to Mac...</span></div>
        <span class="badge capture">${icon("keyboard")}Keyboard active</span>
      </div>
      <div class="row dock">
        <div class="row compose">
          ${icon("keyboard")}
          <input id="textInput" aria-label="Send text to Mac" autocomplete="off" placeholder="Send text to Mac..." onkeydown="if(event.key==='Enter' && !event.isComposing) sendTypedText()" />
          <button id="sendTextBtn" class="icon quiet" aria-label="Send text" title="Send text" onclick="sendTypedText()">${icon("send")}</button>
        </div>
        <div class="row keys">
          <button title="Command + Space" aria-label="Command + Space" onclick="sendKey('cmd+space')"><kbd>⌘Space</kbd></button>
          <button title="Return" aria-label="Return" onclick="sendKey('return')"><kbd>↩</kbd></button>
          <button title="Escape" aria-label="Escape" onclick="sendKey('escape')"><kbd>⎋</kbd></button>
          <button title="Tab" aria-label="Tab" onclick="sendKey('tab')"><kbd>⇥</kbd></button>
        </div>
        <button class="quiet release" title="Release all held keys and mouse buttons" onclick="api('/api/release-inputs', {}, this)">${icon("release")}Release</button>
        <div id="toast" role="status"></div>
      </div>
    </div>

    <aside id="inspector" aria-label="Inspector">
      <section>
        <h2>Protected Prompts</h2>
        <div id="promptsBox" role="status">Checking for prompts...</div>
      </section>
      <section>
        <h2>System Telemetry</h2>
        <dl>
          <dt>Host</dt><dd id="host" class="mono">Unknown</dd>
          <dt>RFB 5900</dt><dd id="rfb" class="state">Checking</dd>
          <dt>pboard</dt><dd id="pboard" class="state">Checking</dd>
          <dt>Screen Lock</dt><dd id="lock" class="state">Checking</dd>
          <dt>Stream</dt><dd id="session" class="state">Connecting</dd>
          <dt>macOS</dt><dd id="macos">Unknown</dd>
        </dl>
      </section>
      <section>
        <h2>Owner Policy &amp; Leases</h2>
        <dl>
          <dt>Policy</dt><dd><span id="policy" class="badge">Checking</span></dd>
          <dt>Kill Switch</dt><dd id="killState">Checking</dd>
          <dt>All leases</dt><dd id="leases">Checking</dd>
        </dl>
        <div class="cap-grid" id="capGrid" role="group" aria-label="Scoped capabilities to grant">
          <label class="cap-item"><input type="checkbox" name="cap" value="protected-prompt" checked />protected-prompt</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="input" />input</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="unlock-session" />unlock-session</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="app-login" />app-login</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="keychain" />keychain</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="service-recovery" />service-recovery</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="virtual-display" />virtual-display</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="clipboard" />clipboard</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="filevault" />filevault</label>
          <label class="cap-item"><input type="checkbox" name="cap" value="power-cycle" />power-cycle</label>
        </div>
        <div class="row grant-controls">
          <input id="grantMinutes" class="grant-ttl mono" type="number" min="1" max="60" value="15" aria-label="Lease duration in minutes (max 60)" title="Lease duration in minutes (max 60)" />
          <button onclick="grantSelected(this)">${icon("shield")}Grant Selected</button>
        </div>
      </section>
      <section>
        <h2><label for="clipBox">Isolated Clipboard</label></h2>
        <textarea id="clipBox" rows="2" placeholder="Paste text or pull from Mac..." spellcheck="false"></textarea>
        <div class="row">
          <button title="Pull from Mac" onclick="pullClip()">${icon("pull")}Pull</button>
          <button title="Push to Mac" onclick="pushClip()">${icon("push")}Push</button>
        </div>
      </section>
      <section>
        <h2>Display &amp; Power</h2>
        <div class="row power">
          <button title="Start 4K virtual display" onclick="api('/api/virtual-display', { action: 'start', width: 1920, height: 1080, hiDpi: true }, this)">${icon("display")}4K Display</button>
          <button title="Stop virtual display" onclick="api('/api/virtual-display', { action: 'stop' }, this)">Stop</button>
          <button onclick="api('/api/wol', {}, this)">${icon("power")}Wake-on-LAN</button>
        </div>
      </section>
      <section>
        <h2>Audit Log</h2>
        <div id="auditBox">Loading...</div>
      </section>
    </aside>
  </main>

  <script>
    const byId = id => document.getElementById(id);
    const canvas = byId('screen');
    const ctx = canvas.getContext('2d', { alpha: false });
    const wrap = byId('canvasWrap');
    const toast = byId('toast');
    let frameWidth = 0;
    let frameHeight = 0;
    let killed = false;
    let pointerMask = 0;
    let live = false;
    let lastMoveSent = 0;
    let toastTimer;
    let stream;
    let streamEpoch = 0;
    let paintQueue = Promise.resolve();
    let inputQueue = [];
    let inputInFlight = false;
    const heldKeys = new Map();
    let expiries = [];

    function toggleInspector() {
      const inspector = byId('inspector');
      inspector.hidden = !inspector.hidden;
      byId('toggle').setAttribute('aria-expanded', String(!inspector.hidden));
    }

    function setToast(msg, error = false) {
      clearTimeout(toastTimer);
      toast.classList.toggle('danger', error);
      toast.textContent = msg;
      toastTimer = setTimeout(() => { toast.textContent = ''; }, 3500);
    }

    async function api(url, body = {}, trigger) {
      if (trigger) {
        if (trigger.getAttribute('aria-busy') === 'true') return null;
        trigger.setAttribute('aria-busy', 'true');
        trigger.disabled = true;
      }
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        if (!res.ok) {
          setToast(data.error || 'Request failed (' + res.status + ')', true);
          refreshStatus();
          return null;
        } else {
          if (data.message) setToast(data.message, data.ok === false);
          if (url === '/api/kill' || url === '/api/unkill') setKilled(url === '/api/kill');
          if (url === '/api/grant') expiries.push(Date.parse(data.lease.expiresAt));
          if (url === '/api/revoke') expiries = [];
          renderLeases();
        }
        refreshStatus();
        return data;
      } catch {
        setToast('Could not reach the console.', true);
        return null;
      } finally {
        if (trigger) {
          trigger.removeAttribute('aria-busy');
          trigger.disabled = false;
        }
      }
    }

    function showStream(state, isLive = false) {
      live = isLive;
      wrap.classList.toggle('offline', !isLive);
      const label = byId('streamState');
      if (label.textContent !== state) {
        label.textContent = state;
        label.title = state;
      }
      byId('statusDot').classList.toggle('ok', isLive);
      if (!isLive) byId('waiting').textContent = state;
    }

    function decodeBase64Png(base64) {
      if (typeof createImageBitmap === 'function') {
        const bin = atob(base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      }
      return new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = 'data:image/png;base64,' + base64;
      });
    }

    function connectStream() {
      stream = new EventSource('/api/stream');
      stream.addEventListener('frame', (ev) => {
        const f = JSON.parse(ev.data);
        const epoch = streamEpoch;
        const decoded = decodeBase64Png(f.pngBase64);
        paintQueue = paintQueue.then(() => decoded).then((bmp) => {
          if (epoch !== streamEpoch) {
            if (bmp && typeof bmp.close === 'function') bmp.close();
            return;
          }
          if (canvas.width !== f.width || canvas.height !== f.height) {
            canvas.width = f.width;
            canvas.height = f.height;
          }
          ctx.drawImage(bmp, 0, 0);
          if (bmp && typeof bmp.close === 'function') bmp.close();
          frameWidth = f.width;
          frameHeight = f.height;
          canvas.setAttribute('data-loaded', '1');
          if (!wrap.hasAttribute('tabindex')) wrap.tabIndex = 0;
          showStream(f.width + '×' + f.height + ' · live', true);
        }).catch(() => {});
      });
      stream.addEventListener('patch', (ev) => {
        const p = JSON.parse(ev.data);
        const epoch = streamEpoch;
        const decoded = decodeBase64Png(p.pngBase64);
        paintQueue = paintQueue.then(() => decoded).then((bmp) => {
          if (epoch !== streamEpoch) {
            if (bmp && typeof bmp.close === 'function') bmp.close();
            return;
          }
          if (canvas.width !== p.frameWidth || canvas.height !== p.frameHeight) {
            canvas.width = p.frameWidth;
            canvas.height = p.frameHeight;
          }
          ctx.drawImage(bmp, p.x, p.y);
          if (bmp && typeof bmp.close === 'function') bmp.close();
          frameWidth = p.frameWidth;
          frameHeight = p.frameHeight;
          canvas.setAttribute('data-loaded', '1');
          if (!wrap.hasAttribute('tabindex')) wrap.tabIndex = 0;
          showStream(p.frameWidth + '×' + p.frameHeight + ' · live', true);
        }).catch(() => {});
      });
      stream.addEventListener('status', (ev) => {
        if (ev.data === 'killed') setKilled(true);
        else showStream(ev.data);
      });
      stream.onerror = () => showStream('reconnecting...');
    }

    function setKilled(active) {
      killed = active;
      const button = byId('killBtn');
      button.setAttribute('aria-pressed', String(active));
      button.title = active ? 'Disengage kill switch and resume' : 'KILL SWITCH';
      byId('killLabel').textContent = active ? 'Resume' : 'Kill Switch';
      byId('killState').textContent = active ? 'Engaged' : 'Off';
      byId('statusDot').classList.toggle('danger', active);
      if (active) {
        streamEpoch += 1;
        stream.close();
        wrap.blur();
        wrap.removeAttribute('tabindex');
        canvas.removeAttribute('data-loaded');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        canvas.width = 0;
        canvas.height = 0;
        frameWidth = frameHeight = pointerMask = 0;
        showStream('Kill switch active');
        expiries = [];
        renderLeases();
      } else if (stream.readyState === EventSource.CLOSED) {
        showStream('connecting');
        connectStream();
      }
    }

    function toCoords(ev) {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return { x: 0, y: 0 };
      return {
        x: Math.min(frameWidth - 1, Math.max(0, Math.round(((ev.clientX - rect.left) / rect.width) * frameWidth))),
        y: Math.min(frameHeight - 1, Math.max(0, Math.round(((ev.clientY - rect.top) / rect.height) * frameHeight))),
      };
    }

    function maskFromButtons(b) {
      return (b & 1) | ((b & 4) >> 1) | ((b & 2) << 1);
    }

    function queueInput(event) {
      const last = inputQueue[inputQueue.length - 1];
      if (last && last.type === event.type) {
        if (event.type === 'pointer' && last.mask === event.mask) {
          inputQueue[inputQueue.length - 1] = event;
          return;
        }
        if (event.type === 'scroll') {
          last.deltaY = Math.max(-20, Math.min(20, last.deltaY + event.deltaY));
          return;
        }
      }
      inputQueue.push(event);
      flushInput();
    }

    // One request at a time, so key and button events reach the Mac in the order they happened.
    async function flushInput() {
      if (inputInFlight) return;
      inputInFlight = true;
      try {
        while (inputQueue.length) {
          const res = await fetch('/api/input', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ events: inputQueue.splice(0, 256) }),
          });
          if (!res.ok) throw new Error('Input rejected (' + res.status + ')');
        }
      } catch {
        inputQueue = [];
        heldKeys.clear();
        pointerMask = 0;
        if (!killed) setToast('Input was not delivered.', true);
      } finally {
        inputInFlight = false;
      }
    }

    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    function sendPointer(ev) {
      const { x, y } = toCoords(ev);
      queueInput({ type: 'pointer', x, y, mask: pointerMask });
    }
    canvas.addEventListener('pointerdown', (ev) => {
      if (!frameWidth || !frameHeight || !live) return;
      ev.preventDefault();
      canvas.setPointerCapture(ev.pointerId);
      wrap.focus();
      pointerMask = maskFromButtons(ev.buttons);
      sendPointer(ev);
    });
    canvas.addEventListener('pointerup', (ev) => {
      if (pointerMask === 0 || !frameWidth) return;
      pointerMask = maskFromButtons(ev.buttons);
      sendPointer(ev);
    });
    canvas.addEventListener('pointercancel', () => {
      if (pointerMask !== 0) releaseInputs();
    });
    canvas.addEventListener('lostpointercapture', () => {
      if (pointerMask !== 0) releaseInputs();
    });
    canvas.addEventListener('pointermove', (ev) => {
      if (!frameWidth || !live) return;
      const mask = maskFromButtons(ev.buttons);
      if (mask !== pointerMask) {
        pointerMask = mask;
        lastMoveSent = Date.now();
        sendPointer(ev);
        return;
      }
      if (pointerMask === 0 && Date.now() - lastMoveSent < 120) return;
      if (Date.now() - lastMoveSent < 40) return;
      lastMoveSent = Date.now();
      sendPointer(ev);
    });
    canvas.addEventListener('wheel', (ev) => {
      if (!frameWidth || !live) return;
      ev.preventDefault();
      const { x, y } = toCoords(ev);
      const deltaY = ev.deltaY > 0 ? 3 : -3;
      queueInput({ type: 'scroll', x, y, deltaY });
    }, { passive: false });

    function sendKeyUp(code) {
      queueInput({ type: 'key', key: heldKeys.get(code), down: false });
      heldKeys.delete(code);
    }
    // The Mac must see the same key go up that went down, but ev.key changes when Shift is released first.
    wrap.addEventListener('keydown', (ev) => {
      ev.preventDefault();
      if (!live) return;
      if (heldKeys.has(ev.code) && heldKeys.get(ev.code) !== ev.key) sendKeyUp(ev.code);
      heldKeys.set(ev.code, ev.key);
      queueInput({ type: 'key', key: ev.key, down: true });
    });
    wrap.addEventListener('keyup', (ev) => {
      ev.preventDefault();
      // macOS browsers never fire keyup for keys released while Command is held.
      if (ev.key === 'Meta') {
        for (const [code, key] of [...heldKeys]) {
          if (!['Meta', 'Shift', 'Control', 'Alt'].includes(key)) sendKeyUp(code);
        }
      }
      if (heldKeys.has(ev.code)) sendKeyUp(ev.code);
    });
    function releaseInputs() {
      pointerMask = 0;
      heldKeys.clear();
      queueInput({ type: 'release' });
    }
    function releaseInputsKeepalive() {
      pointerMask = 0;
      heldKeys.clear();
      inputQueue = [];
      fetch('/api/release-inputs', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
    }
    window.addEventListener('blur', () => {
      if (!killed) releaseInputs();
    });
    window.addEventListener('pagehide', releaseInputsKeepalive);
    window.addEventListener('beforeunload', releaseInputsKeepalive);
    wrap.addEventListener('blur', () => {
      if (!killed) releaseInputs();
    });

    async function pullClip() {
      const data = await api('/api/clipboard/pull');
      if (data && data.text !== undefined) byId('clipBox').value = data.text;
    }
    async function pushClip() {
      const text = byId('clipBox').value;
      await api('/api/clipboard/push', { text });
    }

    function renderLeases() {
      const now = Date.now();
      const active = expiries.filter(expiry => expiry > now);
      byId('leaseBadge').hidden = !active.length;
      if (!active.length) {
        byId('leases').textContent = byId('policy').textContent === 'full-access' ? 'Not needed' : 'None active';
        return;
      }
      const seconds = Math.ceil((Math.min(...active) - now) / 1000);
      const remaining = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      byId('countdown').textContent = remaining;
      byId('leases').textContent = active.length + ' active · ' + (active.length > 1 ? 'next in ' : '') + remaining;
    }

    function showState(id, value, yes, no, on = 'ok', off = 'danger') {
      const el = byId(id);
      el.textContent = value == null ? 'Unknown' : value ? yes : no;
      el.className = 'state ' + (value == null ? '' : value ? on : off);
    }

    function renderPrompts(prompts) {
      const box = byId('promptsBox');
      box.classList.toggle('active', prompts.length > 0);
      byId('statusDot').classList.toggle('warn', !killed && prompts.length > 0);
      if (!prompts.length) {
        box.textContent = 'None detected';
        return;
      }
      box.replaceChildren(...prompts.map(p => {
        const row = document.createElement('div');
        const owner = document.createElement('strong');
        owner.textContent = p.ownerName;
        row.append(owner, ' · ' + p.kind);
        if (p.windowTitle) row.append(document.createElement('br'), p.windowTitle);
        return row;
      }));
    }

    function renderAudit(events) {
      byId('auditBox').replaceChildren(...events.map(event => {
        const row = document.createElement('div');
        row.className = 'audit-row';
        const decision = document.createElement('span');
        decision.className = 'state ' + (event.decision === 'allow' ? 'ok' : 'danger');
        decision.textContent = event.decision;
        const time = document.createElement('time');
        time.title = event.timestamp || '';
        time.textContent = time.title.slice(11, 19);
        row.append(event.action, decision, time);
        return row;
      }));
    }

    async function refreshStatus() {
      let s;
      try {
        const res = await fetch('/api/status');
        if (!res.ok) throw new Error();
        s = await res.json();
      } catch {
        setToast('Could not refresh Mac status.', true);
        return;
      }
      setKilled(Boolean(s.killSwitchActive));
      const h = s.health || {};
      byId('host').textContent = h.hostname || 'Unknown';
      byId('macos').textContent = [h.macosVersion, h.arch].filter(Boolean).join(' · ') || 'Unknown';
      showState('rfb', h.rfbListening, 'Listening', 'Down');
      showState('pboard', h.pboardHealthy, 'Healthy', 'Hung');
      showState('lock', h.screenLocked, 'Locked', 'Unlocked', 'warn', 'ok');
      showState('session', s.streamConnected, 'Persistent', 'Standby', 'ok', '');
      byId('policy').textContent = s.policyMode;
      expiries = (s.activeLeases || []).map(lease => Date.parse(lease.expiresAt));
      renderLeases();
      renderPrompts(s.prompts?.prompts || []);
      renderAudit(s.audit || []);
    }

    async function sendTypedText() {
      const el = byId('textInput');
      const text = el.value;
      if (!text) return;
      if ((await api('/api/type', { text, pressEnter: false }, byId('sendTextBtn'))) && el.value === text) el.value = '';
    }
    async function sendKey(shortcut) { await api('/api/key', { shortcut }); }
    async function toggleKill(trigger) { await api(killed ? '/api/unkill' : '/api/kill', {}, trigger); }
    async function grantSelected(trigger) {
      const checked = [...document.querySelectorAll('#capGrid input[name="cap"]:checked')].map(el => el.value);
      if (!checked.length) {
        setToast('Select at least one capability to grant.', true);
        return;
      }
      const mins = Math.max(1, Math.min(60, Number(byId('grantMinutes').value || 15)));
      byId('grantMinutes').value = String(mins);
      await api('/api/grant', { capabilities: checked, minutes: mins }, trigger);
    }

    connectStream();
    setInterval(() => { if (expiries.length) renderLeases(); }, 1000);
    async function pollStatus() {
      if (!document.hidden) await refreshStatus();
      setTimeout(pollStatus, 5000);
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshStatus();
    });
    pollStatus();
  </script>
</body>
</html>`;
}
