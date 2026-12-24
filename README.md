# t3nokvm

**The open-source software KVM for macOS AI agents.**

[Quick Start](#quick-start) · [Live Test Matrix](docs/PROMPT_MATRIX.md) · [T3 Code Setup](docs/T3_CODE_SETUP.md) · [Architecture](docs/ARCHITECTURE.md) · [Security](SECURITY.md)

`t3nokvm` replaces a $100 USB-C hardware KVM for remote macOS machines running AI coding agents. It integrates directly with T3 Code (and any MCP client) over standard stdio MCP, with an authenticated local Web KVM console that opens right inside T3 Code's preview panel or on your phone.

You keep SIP and FileVault enabled, install zero third-party kernel drivers, and never expose your macOS password to any model.

![t3nokvm Web KVM console showing a remote Mac desktop with owner approval controls](assets/console.png)

## What you get

- **Clicks protected macOS prompts** (TCC, Keychain, `SecurityAgent`, Privacy & Security) over Apple Screen Sharing (RFB Type 30) where `CGEventPost` is blocked.
- **Brokered unlocks:** agents call `mac_unlock_session` / `mac_keychain_unlock` and never see the password (Keychain, `0600` file, or 1Password).
- **App logins:** save a password for one Mac app, and `mac_app_login` types it only into the app with that code signature.
- **Permission testing:** `t3nokvm test-permissions` presses Don't Allow and then Allow on every prompt your app opens, checks what macOS recorded, and saves a report. SIP stays on.
- **Streaming Web KVM** with pointer, drag, scroll, keyboard and clipboard, inside T3 Code's preview panel or on your phone.
- **Survives a hung `pboard`:** open sessions keep working, new ones report it within seconds and point to `t3nokvm recover`, and an optional watchdog restarts a frozen `pboard` in about 4 to 5 seconds.
- **Disconnect without re-locking**, plus a persistent 4K HiDPI headless display (no HDMI dummy plug).
- **FileVault, power and wake:** `fdesetup authrestart`, pre-boot SSH unlock on macOS 26+, Wake-on-LAN, and optional smart-plug power cycling.
- **Auto-reconnect** with exponential backoff after Wi-Fi or SSH drops, plus optional Wi-Fi self-heal.
- **You choose how much it asks:** approve time-boxed leases (the default), or give your agent `full-access` to a Mac once and never be asked again. Either way there is an instant kill switch and a redacting audit log.

**Trust in three lines.** Every input action fails closed and escalates when a protected prompt is on screen or inspection is unavailable. Brokered passwords are typed only after the Lock Screen or a `SecCode`-verified Apple auth field is confirmed, and the Web KVM binds to loopback by default. Read [SECURITY.md](SECURITY.md) for the threat model and [docs/PROMPT_MATRIX.md](docs/PROMPT_MATRIX.md) for the live test evidence.

## Verified live on macOS 15.7.4 Sequoia (SIP + FileVault ON)

Tested on an Apple Silicon M4 MacBook Air (`Mac16,12`) controlled remotely from Windows over SSH-tunneled Apple RFB Type 30, with zero hardware KVM and zero third-party drivers:

| Scenario | `CGEvent` | `t3nokvm` |
| --- | --- | --- |
| `SecurityAgent` admin password auth + Cancel click | Blocked | **PASS** |
| TCC Privacy consent (`UserNotificationCenter` `Don't Allow`) | Blocked | **PASS** |
| Keychain Access modal (`Always Allow` / `Deny` / `Allow`) | Blocked | **PASS** |
| System Settings Privacy toggle + Touch ID `"Use Password..."` | Blocked | **PASS** |
| Lock Screen capture (`2940x1912`) + brokered unlock | Blocked | **PASS** |
| Zero-argv Swift `SecKeychainUnlock` + disconnect retention | N/A | **PASS** |
| Frozen `pboard` (`SIGSTOP`): open sessions keep working, new ones say to run `recover`; watchdog auto-heal (2 failed 2s probes, ~4-5s) | N/A | **PASS** |
| Persistent 4K HiDPI headless display (`CGVirtualDisplay`) | N/A | **PASS** |
| Persistent incremental RFB streaming (`TargetSession`) | N/A | **PASS** |

See [docs/PROMPT_MATRIX.md](docs/PROMPT_MATRIX.md) for full empirical notes and timings.

## Trust Boundary & Threat Model

`t3nokvm` is explicit about OS privilege boundaries (full breakdown in [SECURITY.md](SECURITY.md) and [docs/SECURITY.md](docs/SECURITY.md)):

- **Same-user mode (default quick start):** Protects against accidental or prompt-injected MCP tool misuse (fail-closed prompt escalation, `SecCode`-verified AX focus before typing passwords, zero-argv Keychain unlock, RFB Type 30 anti-downgrade, strict SSH host keys, loopback-only Web KVM). Honest limits: an agent with arbitrary shell access under the same OS UID shares that user's file permissions, and `standard` policy mode permits raw input actions without any lease (avoid `standard` for autonomous agents).
- **Separated owner boundary (recommended for autonomous agents):** Run `sudo ./scripts/install-owner-boundary.sh` to create root-owned `/var/db/t3nokvm` containing root-owned `policy.json` (pins `policyMode`, key, lease, audit, and kill-switch paths), `0400` Ed25519 `owner.key`, `0644` `owner.pub`, Ed25519-signed `leases.json` (legacy HMAC-SHA256 only when a raw non-PEM key is configured), and root-owned `/var/db/t3nokvm/KILL`; run the agent under a separate unprivileged OS user. CLI `grant` / `unkill` require owner auth (interactive TTY plus Touch ID/device password via `t3nokvm-macos authorize-owner` when installed, or a separate root-owned owner auth token file); Web UI `grant` / `unkill` require the owner session token/cookie. Tampered or unsigned leases fail closed.
- **Physical out-of-band hardware KVM:** Still needed if you require isolation independent of the target Mac's OS and network stack (dead Wi-Fi/Ethernet, Recovery Mode `1TR`, or cold-boot FileVault on macOS 15 or older).

## Honest limits vs. a $100 USB-C hardware KVM

On **current Apple Silicon Macs (macOS 26 Tahoe and macOS 27 Golden Gate)**, Apple's built-in pre-boot SSH (`apple_ssh_and_filevault`) covers cold-boot FileVault unlock over Ethernet/Wi-Fi. Only **3 real hardware-only boundaries** remain:

1. **Dead network stack:** If macOS loses Wi-Fi/Ethernet completely, SSH and RFB cannot reach it until connectivity returns (`t3nokvm` auto-reconnects with exponential backoff, and the optional `--wifi-heal` watchdog bounces wedged Wi-Fi interfaces automatically).
2. **Pre-OS screens (Recovery Mode / USB ISO flashing):** Software cannot render macOS Recovery (`1TR`) or emulate a USB installer drive. For firmware revive/restore, Apple Silicon uses a plain USB-C cable from a second Mac via Apple Configurator (`cfgutil`).
3. **One-time 5-second setup:** You flip **Remote Login** and **Screen Sharing** ON once physically on the Mac (preserving owner security).

*On **macOS 15 Sequoia or older**, add a 4th limit: unplanned power-loss FileVault unlock requires physical input or hardware (planned reboots go through `fdesetup authrestart`).*

*As of 2026-12-22, no restart has been run end to end with `t3nokvm`, neither a planned one nor a pre-boot unlock on macOS 26+. Try yours once while someone is near the Mac.*

## Quick Start

On the controller machine (the one running T3 Code):

```bash
git clone https://github.com/omaribrahim6/t3nokvm.git
cd t3nokvm
npm ci && npm link
```

`npm ci` builds `dist/` and `npm link` puts `t3nokvm` on your PATH. If you skip `npm link`, run `node dist/cli.js` wherever these steps say `t3nokvm`.

1. **Bootstrap the target Mac** (once, physically as owner):
   Enable **System Settings > General > Sharing > Remote Login** and **Screen Sharing**, then run this on the Mac:
   ```bash
   ./scripts/setup-macos-host.sh
   ```
   *(Optional: install the self-healing `pboard` + Wi-Fi watchdog with `WITH_WIFI_HEAL=true ./scripts/install-watchdog.sh`.)*

2. **Configure a target and run `doctor`** (back on the controller):
   ```bash
   ssh-copy-id <mac-username>@<mac-ip>     # t3nokvm signs in with your SSH key (ssh-keygen makes one)
   t3nokvm init --target mac --host <mac-ip> --user <mac-username>
   t3nokvm doctor --target mac
   ```
   `init` asks once whether your agent may do everything on this Mac without asking you. Change it any time with `t3nokvm policy full-access` or `t3nokvm policy owner-approved`; each Mac has its own setting.

   `init` also prints a command that saves your Mac password for t3nokvm. Run it before `doctor`, which signs in to the Mac to check that everything works.

3. **Connect to T3 Code (MCP + Live Web Console):**
   ```bash
   t3nokvm print-t3-config                 # Register stdio MCP server in T3 Code
   t3nokvm ui --target mac --port 4777     # Open printed /?token=... URL in T3 preview
   ```

4. **Verify on your own Mac:**
   ```bash
   t3nokvm verify --target mac --out ./verify-reports/mac
   ```

See [CHANGELOG.md](CHANGELOG.md) for what changed in each release.

## Documentation

- [T3 Code Setup & 21-Tool MCP Reference](docs/T3_CODE_SETUP.md)
- [Guides: stop typing your Mac password, help a relative with their Mac](docs/GUIDES.md)
- [macOS prompt changelog](docs/prompts/README.md)
- [Empirical macOS Prompt Matrix](docs/PROMPT_MATRIX.md)
- [Architecture, Watchdog, Power & DFU](docs/ARCHITECTURE.md)
- [Research Notes (X Thread & macOS Internals)](docs/RESEARCH.md)
- [Roadmap](docs/ROADMAP.md)
- [Security Model & Threat Boundaries](SECURITY.md)
- [Contributing](CONTRIBUTING.md)

## License

MIT License (see [LICENSE](LICENSE)).

## Unofficial Project & Trademarks

`t3nokvm` is an independent, **unofficial** open-source project built for the T3 Code community and any MCP client. It is not affiliated with, endorsed by, or sponsored by T3 Tools, Inc. "T3 Code" and related marks belong to T3 Tools, Inc.
