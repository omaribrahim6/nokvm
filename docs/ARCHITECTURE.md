# Architecture (`t3nokvm` v0.3.0)

`t3nokvm` replaces a $100 USB-C hardware KVM for macOS AI agents with a persistent, owner-authorized software control plane integrated directly into T3 Code's MCP infrastructure.

---

## 1. Persistent Control Plane & Streaming Pipeline

```text
T3 Code Agent (MCP stdio)      Browser / T3 Preview Panel / Phone
          │                                   │ (Owner Token + SSE Stream)
          ▼                                   ▼
   t3nokvm MCP Server                  t3nokvm Web Console
          │                                   │
          └──────────────┬────────────────────┘
                         ▼
          PolicyEngine + OwnerSessionAuth + Kill Switch
          Zero-Exposure SecretBroker + Redacting AuditLogger
                         │
                         ▼
               TargetSessionManager
        (Persistent SSH Tunnel + Persistent Incremental RFB)
                         │
                         ▼
           macOS Target (Apple Silicon / Intel)
        ├── screensharingd (RFB 003.889 Type 30 DH + AES-128-ECB)
        ├── t3nokvm-macos (ScreenCaptureKit, AXUIElement, SecKeychainUnlock stdin,
        │                  CGVirtualDisplay, Aqua pboard Watchdog LaunchAgent)
        ├── Optional t3nokvm-vhid (Karabiner-DriverKit-VirtualHIDDevice)
        └── Power / Boot layer (fdesetup authrestart, Tahoe pre-boot SSH,
                                pmset/systemsetup, Wake-on-LAN, optional smart plug)
```

### Why Persistent Incremental RFB Matters
- Each one-shot RFB handshake + full-frame PNG encode over LAN takes ~2-3 seconds.
- `TargetSession` (`src/runtime/target-session.ts`) keeps ONE SSH tunnel and ONE RFB connection open, requests incremental `FramebufferUpdate` rects, and pushes frames over SSE to the authenticated Web KVM console. After 60s without an update it asks for one pixel and reconnects only if the Mac does not answer.
- `RfbPool` (`src/transport/rfb-pool.ts`) does the same for `t3nokvm mcp`: one connection per target, actions one at a time, a one-pixel round trip before each reuse and after each action's input. It closes after 2 idle minutes, within 500ms of the kill switch, on a configuration change, and when the MCP client disconnects. CLI commands and `mac_verify_prompts` still use one-shot connections.
- Input latency is realistic HTTP + RFB timing: the Web UI throttles pointer moves to 40ms, `RfbClient.click` waits 25-50ms between press and release, and key shortcuts wait ~15ms per transition. There is no zero-latency input queue.
- `RfbClient` tracks every held keysym and mouse button mask; Kill Switch activation and connection teardown release held inputs, and the Web UI sends a best-effort release request on blur. Browser crash or network loss is not a hard guarantee that release delivery succeeds.

---

## 2. Security & Control Boundary
- **Independent Owner Authentication (`src/security/owner-session.ts`)**: `t3nokvm ui` generates an ephemeral bearer token exchanged into an `HttpOnly; SameSite=Strict` cookie at `/?token=...`. Every `/api/*` endpoint rejects unauthenticated callers with `401`; query-string owner tokens are only accepted for the initial exchange, not as API auth. The cookie gets `Secure` only under explicit HTTPS cookie mode, so publish the console only behind Tailscale Serve HTTPS when remote.
- **Kill Switch Termination**: The Web UI server polls the local and root-owned system kill files every 500ms; when `KILL` is engaged it invokes `sessionManager.killAll()`, releases held keys/buttons, closes SSE streams, revokes active leases on the UI path, and returns `423 Locked` on control routes. CLI `t3nokvm kill` writes the local and root-owned system kill files (when permitted) and revokes leases; any separately running MCP/UI process tears down on its next kill check/poll, so teardown is near-immediate rather than synchronous across processes.
- **Zero-Argv Keychain Unlock**: `t3nokvm-macos keychain-unlock` calls Apple's `SecKeychainUnlock` directly in Swift reading at most 4096 bytes from stdin, stripping one trailing line terminator and zeroing the password buffer after use, preventing credential exposure in `ps` / process argv.
- **Unlock Safety Guard**: `mac_unlock_session` permits typing the brokered password only when `CGSSessionScreenIsLocked == true` or `t3nokvm-macos inspect-focus` reports `available`, `verifiedCodeSignature`, `ownedByProtectedAuth`, and `isSecureTextField`. Protected auth ownership requires an Apple-anchored `SecCode` check, an allowlisted Apple bundle identifier, and an executable path under `/System/Library/`; prompt presence alone is not sufficient, and focus is re-checked before injection. When the helper is missing or has no Accessibility permission, as over SSH, the same check passes only if the process holding secure keyboard input (`kCGSSessionSecureInputPID`) is frontmost, Apple-signed, on that allowlist and under `/System/Library/`.
- **Explicit Isolated Clipboard**: `mac_clipboard` (`pull` / `push`) runs with a strict 2-second deadline completely isolated from RFB video and input, so a hung `pboard` daemon can never stall control.

---

## 3. On-Mac Self-Healing Aqua Watchdog (`com.t3nokvm.watchdog`)
- Installed reversibly into `gui/$UID` via `scripts/install-watchdog.sh` (removed via `scripts/uninstall-watchdog.sh`).
- Runs a `DispatchSourceTimer` with its first probe 1 second after startup and then every 2 seconds, probing `pbpaste` in an isolated subprocess with a 500ms timeout.
- After 2 consecutive probe failures, restarts `pboard` (`killall -9 pboard`), sleeps 0.6s, and verifies recovery with a 1s post-probe. Recovery typically takes roughly 4 to 5 seconds from freeze; there is no 2-second guarantee.
- Optionally retains a LaunchAgent-owned `CGVirtualDisplay` (`3840x2160` 4K HiDPI) inside the active Aqua session (`WITH_VIRTUAL_DISPLAY=true`).
- Optionally monitors default gateway reachability (`WITH_WIFI_HEAL=true` / `--wifi-heal`) and bounces the detected macOS Wi-Fi interface (`networksetup -setairportpower <dev> off/on`) after sustained connectivity loss (default 15 misses / ~30s, 120s cooldown), paired with bounded exponential-backoff RFB auto-reconnect (`1s -> 15s`) in `TargetSession`.

---

## 4. Power, Wake, Reboot & Firmware Recovery Boundary

| Scenario | Mechanism in `t3nokvm` | Honest Hardware / OS Boundary |
| --- | --- | --- |
| Sleeping Mac on LAN | `mac_wake_on_lan` (`src/power/wol.ts` UDP port 9 magic packet) + `pmset -a womp 1` | Requires local subnet broadcast (or a LAN peer across VPN). |
| AC power loss on Mac mini / Studio / Pro | `mac_power_status` configures `pmset -a autorestart 1` + `systemsetup -setrestartfreeze on` | Does not apply to battery-powered laptops while charged. |
| Planned FileVault reboot | `mac_filevault_unlock(action="authrestart")` gated by `fdesetup supportsauthrestart` | Fails closed if the Mac reports `supportsauthrestart = false`. |
| Cold-boot FileVault unlock | `mac_filevault_unlock(action="preboot-unlock")` (Apple Silicon macOS 26 Tahoe+ `apple_ssh_and_filevault`, strict host-key option) | Pre-Tahoe (macOS <= 15) cold boots have no pre-boot SSH daemon. |
| Hard power cycle on frozen desktop kernel | Optional `mac_power_cycle` (`src/power/provider.ts`: Shelly Gen2, Tasmota, Home Assistant, `generic-http` webhook with receiver-managed restore) with 120s cooldown | Cannot power-cycle a charged battery-powered MacBook. |
| Managed desktop Mac labs (Mac mini/Studio/Pro) | `mac_power_status` reports Apple Lights Out Management (LOM) hardware eligibility | Requires MDM enrollment + peer Mac controller on Ethernet subnet. |
| Firmware revive / restore (DFU) | Documented peer USB-C recovery (`cfgutil` / Apple Configurator / Asahi `macvdmtool`) | Requires physical USB-C data cable connected to a peer host. |
