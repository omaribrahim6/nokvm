# Changelog

All notable changes to `t3nokvm` will be documented in this file.

## [Unreleased]

### Added
- **Full access, per Mac**: `t3nokvm policy full-access --target <id>` lets agents do everything on one Mac without asking, while other Macs still ask. `init` asks once for a new Mac. This is the former `autonomous-lab` mode, whose name still works.
- **App logins**: `t3nokvm app-login add` saves a password for one Mac app, and `mac_app_login` types it only into the app with that code signature. The agent never sees it. Browsers are refused.
- **Permission testing**: `t3nokvm test-permissions --app <path>` and `mac_test_permissions` open an app with its permissions reset, press Don't Allow on every prompt, repeat with Allow, and report what macOS recorded and whether the app kept running.
- **macOS prompt changelog**: `test-permissions --baseline <report.json>` lists what changed since an earlier report. A monthly GitHub job does this for macOS 15 and 26 with a small sample app, and fails when Apple changed a prompt. The recorded prompts are in `docs/prompts`.
- **Who asked**: when `unlock` or `mac_unlock_session` answers an administrator prompt, the result and the audit log name the program that opened it. This never blocks anything.
- **[Guides](docs/GUIDES.md)** for never typing your Mac password into a prompt again, and for helping a relative with their Mac.
- **`mac_drag`** and `t3nokvm drag`: press at one point, move to another and release, for selecting text, moving windows, dragging files and moving sliders. It follows the same prompt check and lease rules as `mac_click`.

### Changed
- **`init --policy` applies to that Mac only**. It used to change the mode for every configured Mac. Turning on `full-access` now needs an interactive terminal or an owner auth token, as `grant` does.
- **`init` keeps a Mac's other settings**, such as `macAddress` and `powerPlug`, when run again.
- **MCP actions reuse one connection**: `t3nokvm mcp` keeps a Screen Sharing connection open per target instead of a new SSH tunnel and login for every call. On a test Mac, moves and scrolls went from about 1.85s to 0.37s and repeat screenshots from about 1.7s to 0.49s. The connection closes after 2 idle minutes, when the kill switch engages, when the target's configuration changes, or when the MCP client disconnects.
- Prompt and focus inspection run in parallel before each input action.

### Fixed
- **First click or key lost on macOS 26**: macOS 26 ignores input for the first 2 seconds of a Screen Sharing connection, so one-shot commands such as `t3nokvm click` and `t3nokvm type` did nothing there. t3nokvm now waits before the first input of a connection. macOS 15 is not affected and does not wait.
- **Several users logged in to one Mac**: the lock state and the focused password field could be read from another user's session. They now come from the user t3nokvm signs in as.
- **`doctor` signs in to Screen Sharing**: it passed with no saved password or a wrong one, and the first real command then failed. It now fails with the reason.
- **First setup**: `init` prints a password command that works in bash, zsh and sh and never leaves the file readable by others. SSH errors now name the fix, such as `ssh-copy-id`, and the README covers the SSH key and password steps.
- **Keychain messages over SSH**: `doctor` always warned that the login keychain was locked and suggested a command that could not change it, because macOS unlocks it only for one SSH login. `keychain` and `mac_keychain_unlock` now say so.
- **Typing with a non-English keyboard layout**: while the Mac used an Arabic layout, spaces and ``' , . / 0 ; = ` `` were lost, and each space switched the user's input source. Typing now uses the Mac's English layout and restores the user's afterwards. Shortcuts such as `cmd+,` do the same, and the space bar works with any layout.
- **More than one monitor**: with a second screen attached, clicks landed in the wrong place and screenshots squashed both screens into one. t3nokvm now reads the screen layout the Mac sends, so coordinates are exact on every screen, for any arrangement and any mix of Retina and normal monitors. A screenshot shows the whole desktop, and its pixels are still the coordinates `mac_click` expects. `mac_screenshot` lists the screens when there is more than one.
- **Input with uneven monitors**: when no screen covered the top-left corner of the desktop, input was reported as not confirmed and an idle stream disconnected.
- **Monitors plugged in or removed during a session** are picked up before the next action.
- **Lock screen unlock**: `mac_unlock_session` and `t3nokvm unlock` reported success without checking. They now wait until the Mac is unlocked, fail if it stays locked, and warn when macOS will lock it again on disconnect.
- **Admin commands work without passwordless sudo**: `recover --restore-state`, `recover --screensharing`, the planned FileVault restart and the power settings use the configured login password, sent over stdin and never cached. Before, they failed on most Macs.
- **A frozen clipboard service no longer hangs the connection**: macOS opens the clipboard before it answers the first viewer, so a frozen `pboard` blocked every new Screen Sharing connection. t3nokvm now detects this in about 7 seconds and says to run `recover`. Connections that are already open keep working.
- **`recover` keeps your clipboard**: it always restarted `pboard`, which discarded whatever was copied. It now restarts it only when it does not respond.
- **Admin password prompts can be unlocked over SSH**: `mac_unlock_session` always refused on an unlocked screen, because its focus check needs an Accessibility permission SSH does not have. It now also accepts secure keyboard input held by the frontmost, Apple-signed macOS prompt. This needs no permission and no helper. Password boxes drawn by other processes are still refused.
- **Works on a Mac with no developer tools**: prompt detection, display size, clipboard and the `pboard` check used `python3` and `swift`, which on a stock Mac are stubs that open an install dialog. Without the Swift helper every input was refused. They now use `osascript` and `perl`, which ship with macOS.
- **Privacy & Security page is protected again**: the Swift helper never recognised System Settings, so its Privacy & Security switches needed no lease. Input now needs a `protected-prompt` lease while that page is showing, and only then. Other System Settings pages do not. Rebuild the helper with `scripts/setup-macos-host.sh`.
- **Clipboard text**: accents, Arabic and emoji are no longer corrupted when the controller sends no `LANG`, as on Windows.
- **`verify` password prompt scenario**: the test prompt opens in the Mac's desktop session. Started over SSH, it never appeared and the scenario always reported `blocked`.
- **Web KVM stream dropped on real screens**: a viewer was disconnected as soon as one frame exceeded Node's socket buffer, so any normal-size desktop never streamed. Slow viewers now skip outdated frames and resync with the newest one; only a viewer that stops reading is disconnected.
- **Large Zlib rectangles**: the size limit follows the rectangle's dimensions instead of a flat 1 MiB, so detailed full-screen updates no longer kill the connection.
- **Idle desktops**: an unchanged screen no longer times out and reconnects every 60 seconds. The client probes the server with a 1x1 refresh and disconnects only if it does not answer.
- **Lost one-shot input**: CLI and MCP actions could close the tunnel before the Mac read the last event, which dropped about half of all moves in live testing. They now wait for the Mac to answer, and fail if it does not.
- **Command and Option were swapped** over Screen Sharing: `cmd+a` now arrives as Command and `option+a` as Option.
- **Emoji**: characters outside the basic plane are typed instead of silently dropped. Typing is also about 4x faster.
- **Unchanged pixels are no longer re-sent**: macOS resends small identical regions many times a second. The Web KVM now sends only regions that changed, as separate patches, so a nearly still Retina desktop stopped streaming a full frame several times a second.
- **Web KVM input order**: keyboard, pointer and wheel events are sent in order through one batched `/api/input` endpoint, which replaces `/api/pointer`, `/api/scroll` and `/api/key-raw`.
- **Stuck keys**: releasing Shift before a letter, or using a Command shortcut from a Mac browser, no longer leaves the key held on the remote Mac.
- **Scroll distance**: `mac_scroll` sends up to the documented 50 steps over RFB (it stopped at 20), and `deltaY: 0` does nothing.
- **`t3nokvm ui`**: a port already in use gives a clear error, and Ctrl+C or SIGTERM releases held input and closes the SSH tunnel.
- **Web KVM status polling**: requests no longer overlap, pause while the tab is hidden, and read only the end of the audit log.
- **Dependencies**: `zod` 4.6.7 resolves GHSA-mrhx-c7xc-m3w5.
- **Shared input guard (`src/security/input-guard.ts`)**: CLI `click`/`type`/`key`/`scroll` now run the same fail-closed protected-prompt and AX secure-field escalation as MCP tools, instead of a weaker CLI-only check.
- **`verify` capabilities**: CLI and `mac_verify_prompts` require every capability the selected scenarios use (`virtual-display`, `service-recovery`, `keychain`, `unlock-session`), not only `protected-prompt`.
- **Plaintext RFB guard on the streaming path**: `TargetSession` refuses non-loopback direct RFB without `rfbAllowPlaintextLan` and tunnels with `sshHostKeyStrict: false`, matching one-shot commands.
- **Reconnect after a failed first connect**: a failed initial or manual connect now re-arms exponential-backoff reconnect instead of leaving the Web KVM stuck offline.
- **Screenshot coordinates**: `mac_screenshot` returns a logical-size image by default so image pixels match `mac_click` coordinates; `fullResolution: true` returns framebuffer pixels and reports `imageCoordinateSpace`. `mac_move` and `mac_scroll` accept `coordinateSpace`. SCK captures report correct logical size and pick the main display.
- **IPv6-embedded SSRF**: smart-plug URLs such as `http://[::ffff:a9fe:a9fe]/` and `http://[::169.254.169.254]/` are rejected like their IPv4 forms.
- **System policy and secret files**: `/var/db/t3nokvm/policy.json` and secret files are opened with `O_NOFOLLOW|O_NONBLOCK` and checked with `fstat`, closing a symlink and FIFO race. The owner boundary installer preflights `owner-auth.token` and `audit.jsonl`.
- **Resource caps**: `runCommand` output is capped at 4 MiB and SSH tunnel stderr at 8 KiB; MCP `mac_type` text is capped at 4096 characters and `mac_scroll` delta at +/-50.
- **Verify artifacts**: report files are created exclusively (`wx`), probe processes are always cleaned up, and Markdown table cells are escaped.
- **Web KVM console**: pointer events with capture (touch and pen work), clamped coordinates, an offline overlay that blocks input, busy state on buttons, and no lost typed text on failure. Frames are not PNG-encoded when nobody is watching.
- **Faster frames**: row-copy `blitRaw`, in-place `copyRect`, and PNG deflate level 3.
- **Windows controllers**: `init` defaults the Mac user from `USERNAME` and prints a PowerShell secret recipe, `mode: "local"` explains how to point at a Mac, and pre-boot FileVault unlock reports that it needs a POSIX controller.
- **Swift helper**: Keychain password bytes are zeroed on the oversize path.

### Added
- `t3nokvm --version`, `-h` help, and a human-readable `doctor` checklist (`--json` keeps the full report).
- `doctor` explains SSH failures (Remote Login, `known_hosts`) instead of reporting an unreachable RFB port.
- Host scripts check for macOS, Xcode Command Line Tools and `python3` up front with `xcode-select --install` hints.
- `tsconfig.test.json` so `npm run typecheck` covers `test/`; CI adds `windows-latest`, a CLI smoke test, `npm pack --dry-run`, read-only permissions and concurrency.
- Web KVM console screenshot in the README.

## [0.3.0] - 2026-12-20

### Security
- **Apple DH validation**: RFB Type 30 rejects degenerate Diffie-Hellman parameters and public keys.
- **RFB DoS caps**: bounded framebuffer dimensions and pixel counts, rectangles per update, buffered bytes, and field lengths.
- **SSH and shell quoting**: remote commands and paths are quoted consistently, and FileVault unlock requires strict host keys.
- **Secret files**: file secrets must be regular, owner-only, and not symlinks; size is bounded.
- **Power SSRF**: smart-plug URLs are validated against metadata, link-local and unspecified addresses; Wake-on-LAN input is validated.
- **Web Console**: Host and Origin checks, a strict Content-Security-Policy, request body caps, and live stream teardown on Kill Switch.
- **AX secure-field escalation**: typing into a secure text field of a protected auth process requires an elevated lease.
- **System policy lock**: a root-owned `/var/db/t3nokvm/policy.json` pins policy mode and key, lease, audit and kill paths; lease reads close a TOCTOU window, and the CLI enforces `PolicyEngine` for every command.
- **Swift helper**: verifies Apple `SecCode` identity for prompt and focus inspection, and hardens the VHID client and install scripts.

### Fixed
- Swift helper builds on SwiftPM by replacing the unavailable `PROC_PIDPATHINFO_MAXSIZE` macro with `4 * Int(MAXPATHLEN)`.

### Tests
- Pen-test regression suite (`test/deep-pentest-regressions.test.ts`) covering the fixes above.

## [0.2.1] - 2026-12-20

### Added
- **Exponential-Backoff RFB Auto-Reconnect (`src/runtime/target-session.ts`, `src/ui/server.ts`)**: `TargetSession` automatically reconnects with bounded exponential backoff (`1s -> 15s`) after Wi-Fi or SSH drops, streams `reconnecting`/`reconnected` status to the Web KVM console, and cancels cleanly on `close()` / Kill Switch.
- **Optional macOS Wi-Fi Self-Heal (`Watchdog.swift`, `scripts/install-watchdog.sh`)**: `--wifi-heal` (`WITH_WIFI_HEAL=true`) monitors default gateway reachability and automatically bounces the Wi-Fi device via `networksetup -setairportpower` after sustained loss with a 120s cooldown.

## [0.2.0] - 2026-12-20

### Added
- **Persistent Incremental RFB Streaming (`src/runtime/target-session.ts`)**: keeps one SSH tunnel and one RFB session alive per target with incremental `FramebufferUpdate` decoding, SSE streaming in `t3nokvm ui`, and automatic `releaseAllInputs()` on blur, disconnect, or Kill Switch.
- **Independent Owner Authentication (`src/security/owner-session.ts`)**: ephemeral 48-hex-char owner bearer token and `HttpOnly; SameSite=Strict` cookie required for all Web KVM UI and `/api/*` endpoints.
- **Full Interactive Browser KVM (`src/ui/server.ts`)**: real-time SSE stream, mouse drag/right-click/wheel, direct keyboard capture, explicit isolated clipboard push/pull, Wake-on-LAN button, and instant Kill Switch stream termination.
- **Native Swift Zero-Argv Keychain & Self-Healing Aqua Watchdog**: `t3nokvm-macos keychain-unlock` (`SecKeychainUnlock` via stdin), `t3nokvm-macos watchdog` (2s isolated `pboard` probe + auto-recovery + optional `CGVirtualDisplay`), and reversible `scripts/install-watchdog.sh` / `uninstall-watchdog.sh`.
- **Hardware-Free Power & Wake Recovery**: pure Node.js Wake-on-LAN (`src/power/wol.ts`), native macOS power/freeze resilience (`src/macos/power.ts`), and optional smart-plug adapters with cooldown interlock (`src/power/provider.ts`: Shelly Gen2, Tasmota, Home Assistant, Generic HTTP).
- **4 new MCP tools (18 total)**: `mac_clipboard`, `mac_wake_on_lan`, `mac_power_status`, and `mac_power_cycle`, plus `fdesetup supportsauthrestart` gating and strict SSH host-key option for FileVault unlock.

## [0.1.0] - 2026-12-19

### Added
- Pure TypeScript RFC 6143 RFB client supporting Apple Screen Sharing Security Type 30 (Diffie-Hellman + MD5 + AES-128-ECB), legacy VNC Type 2 (pure-TS DES), Zlib/Raw/CopyRect/DesktopSize framebuffer decoding, PNG output, and clipboard decoupling (`ServerCutText` isolation immune to hung `pboard`).
- T3 Code stdio MCP server (`t3nokvm mcp`) exposing 14 tools for macOS inspection, control, prompt detection, brokered session/Keychain/FileVault unlock, service recovery, virtual display management, and empirical verification.
- Owner-authorization policy engine (`observe`, `standard`, `owner-approved`, `autonomous-lab`), time-boxed capability leases, instant kill switch (`t3nokvm kill`), zero-exposure secret broker, and secret-redacting JSONL audit log.
- Native macOS Swift companion (`native/macos-helper` / `t3nokvm-macos`) providing ScreenCaptureKit capture, AXUIElement prompt button inspection, CGEvent baseline control, persistent `CGVirtualDisplay` headless monitor, and macOS 15+ CoreHID `HIDVirtualDevice` entitlement probe.
- Optional C++23 Karabiner DriverKit VirtualHIDDevice client (`native/macos-vhid` / `t3nokvm-vhid`) with closed-loop hardware relative pointer positioning.
- Empirical macOS prompt & capability verification harness (`t3nokvm verify`) and host bootstrap scripts (`scripts/setup-macos-host.sh`).
