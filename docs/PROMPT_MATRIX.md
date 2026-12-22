# Empirical macOS Protected Prompt & Capability Matrix

> **Verified Live Hardware Environment (2026-12-19)**: Apple Silicon MacBook Air (`arm64`), **macOS 15.7.4 Sequoia (Build 24G517)**, **SIP Enabled**, **FileVault Enabled**, controlled remotely from a Windows 11 host over LAN + SSH-tunneled Apple RFB `003.889` (Security Type 30 Diffie-Hellman). Zero external KVM hardware and zero third-party kernel/DriverKit extensions installed.

## 1. Live Empirical Results: Protected Permission Prompts & System UI

| Prompt / Scenario | Target Process / Layer | `cgevent` (`CGEventPost`) | `rfb` (Native `screensharingd`) | `driverkit` (Optional Karabiner VHID) | Physical USB-C KVM | Empirical Evidence (macOS 15.7.4) |
| --- | --- | --- | --- | --- | --- | --- |
| **Apple RFB Type 30 DH Capture & Control** | `screensharingd` (`RFB 003.889`) | N/A | **PASS** | N/A | Pass | Connected from Windows to MacBook Air, captured `2940x1912` Retina PNG (secType=30). Confirmed RFB `PointerEvent` uses 2x framebuffer coords while Quartz/AX uses 1x logical (`1470x956`); `t3nokvm` now auto-scales logical -> framebuffer. |
| **`SecurityAgent` Admin Auth Prompt (Password + OK)** | `SecurityAgent` (`osascript ... with administrator privileges`) | **BLOCKED** (Escape ignored; `AXUIElement` buttons hidden `[]`) | **PASS** | Optional (unneeded when RFB active) | Pass | Visible in **both** RFB and `ScreenCaptureKit`. Zero-exposure brokered password + Return via RFB dismissed dialog and executed `echo T3NOKVM_ADMIN_SUCCESS`. |
| **`SecurityAgent` Mouse Click (`Cancel`)** | `SecurityAgent` | **BLOCKED** (click at `(675, 451)` ignored) | **PASS** | Optional | Pass | RFB click at framebuffer `(1350, 902)` dismissed dialog immediately. |
| **TCC Privacy Consent (`Allow` / `Don't Allow`)** | `UserNotificationCenter` (Contacts access prompt) | **BLOCKED** (click on "Don't Allow" at `(675, 324)` ignored) | **PASS** | Optional | Pass | RFB click on "Don't Allow" at framebuffer `(1350, 648)` dismissed dialog immediately. |
| **Keychain Access Modal (`Always Allow` / `Deny` / `Allow`)** | `SecurityAgent` (`SecItemCopyMatching` on `-T ""` item) | **BLOCKED** (both Escape and click on `Deny` ignored) | **PASS** | Optional | Pass | RFB accepted brokered password entry and RFB click on `Deny` at `(1596, 710)` dismissed modal immediately. |
| **System Settings -> Privacy & Security Toggle + Touch ID Fallback** | `System Settings` + Touch ID `"Use Password..."` sheet | **BLOCKED** | **PASS** | Optional | Pass | RFB clicked Accessibility toggle, triggered Touch ID `"Privacy & Security is trying to unlock system settings"` sheet, accepted `Return` on `"Use Password..."` + brokered password + `Return` to authenticate and dismiss. |
| **Lock Screen Capture & Zero-Exposure Unlock** | `loginwindow` / Lock Screen (`SACLockScreenImmediate`) | **BLOCKED** | **PASS** | Optional | Pass | Confirmed `CGSSessionScreenIsLocked = true`, captured live `2940x1912` Lock Screen via RFB, unlocked via zero-exposure brokered RFB input, confirmed `CGSSessionScreenIsLocked = false`. |
| **Hung Clipboard Daemon (`pboard`) Immunity & Recovery** | `pboard` (`killall -STOP pboard`) | N/A | **PASS** | N/A | Pass | Confirmed `pboardHealthy=false` during `SIGSTOP`, RFB still captured `2940x1912` without stalling, `mac_recover_services` restarted `pboard` and restored `pboardHealthy=true` without reboot. |
| **Keychain Brokered Unlock & Disconnect Retention** | `securityd` + `com.apple.RemoteManagement` | N/A | **PASS** | N/A | Pass | Brokered `t3nokvm-macos keychain-unlock` (`SecKeychainUnlock` over stdin) read protected item (`SSH_KC_OK`) with zero password exposure. With `RestoreMachineState=NO`, RFB disconnect kept `CGSSessionScreenIsLocked = false`. *(macOS nuance: each independent SSH login gets its own `securityd` audit session, so SSH commands touching Keychain should unlock in the same shell or Aqua session.)* |
| **Persistent 4K Headless Virtual Monitor (No HDMI Plug)** | `CGVirtualDisplay` (`t3nokvm-macos`) | N/A | **PASS** | N/A | Pass (EDID) | `t3nokvm-macos virtual-display --width 1920 --height 1080 --hidpi` enumerated `T3NoKVM Virtual Display` (`displayID: 4`, `3840 x 2160` 4K UHD Retina) in `SPDisplaysDataType`. |
| **Native Zero-Argv Swift Keychain Unlock (`SecKeychainUnlock`)** | `Security.framework` (`t3nokvm-macos keychain-unlock`) | N/A | **PASS** | N/A | Pass | Live-verified on M4 MacBook Air (`Mac16,12`, macOS 15.7.4): `unlocked: true, statusCode: 0`, password read strictly from stdin with zero `ps`/argv exposure. |
| **Persistent Incremental RFB Streaming (`TargetSession`)** | `screensharingd` + persistent SSH tunnel | N/A | **PASS** | N/A | Pass | Live-verified on `Mac16,12`: `2940x1912` stream connected, 3 persistent inputs sent over the existing session (no per-action SSH/RFB reconnect; each action still pays HTTP + RFB press/release timing, 15-50ms per step), 3 incremental frames delivered; auto-reconnects with exponential backoff (`1s -> 15s`) after drops. On 2026-12-19 idle desktops could hit a 60s RFB read timeout and reconnect; since 2026-12-22 the client probes an idle server instead (answered in 8 to 10 ms in a live test on `Mac16,12`, macOS 15.7.4). |
| **Input Delivery and Key Mapping over RFB** | `screensharingd` | N/A | **PASS** | N/A | Pass | Live-verified on 2026-12-22 on `Mac16,12` (macOS 15.7.4). One-shot moves with an immediate disconnect: 5 of 10 landed before input confirmation, 40 of 40 after. Keysyms measured as: `Alt_L`/`Super_L` arrive as Command, `Meta_L` as Option. ASCII, accents, Arabic and emoji typed into TextEdit matched exactly. |
| **Self-Healing Aqua Watchdog (`t3nokvm-macos watchdog`)** | `gui/$UID` LaunchAgent (`DispatchSourceTimer`) | N/A | **PASS** | N/A | N/A | Live-verified on `Mac16,12`: after `killall -STOP pboard`, detected 2 consecutive failed probes, restarted `pboard`, and verified `postCheck=true`. With a 1s first probe, 2s cadence, two-failure threshold, 0.6s post-kill sleep, and 1s post-probe, recovery typically takes ~4 to 5 seconds from freeze; there is no 2-second guarantee. Supports optional `--wifi-heal` gateway check + Wi-Fi bounce. |
| **`CoreHID` (`HIDVirtualDevice`, macOS 15+)** | `CoreHID.framework` | N/A | **BLOCKED** for unentitled OSS | Use RFB or Karabiner instead | N/A | Empirically verified on both GitHub `macos-15` runner and MacBook Air 15.7.4: `sdkAvailable: true, virtualDeviceInitialized: false` without Apple's restricted `com.apple.developer.hid.virtual.device` entitlement. |
| **FileVault Planned Reboot** | `fdesetup authrestart` | N/A | Supported (macOS 13-27) | N/A | Pass | Live-verified on `Mac16,12` (macOS 15.7.4): `FileVault is On.` and `fdesetup supportsauthrestart = true` (`prebootSshSupported: false`; macOS 26 Tahoe+ adds native Apple Silicon pre-boot SSH unlock via `apple_ssh_and_filevault`). |

### Key Takeaway
**Native macOS Screen Sharing (`screensharingd` via Apple RFB Security Type 30) defeated every `CGEvent` synthetic-input restriction we tested on macOS 15.7.4 Sequoia with SIP and FileVault enabled, requiring zero external hardware and zero third-party DriverKit extensions.**

Two real-hardware engineering findings baked directly into `t3nokvm`:
1. **Automatic Retina Coordinate Scaling**: Apple's RFB `PointerEvent` operates in physical framebuffer pixels (`2940x1912`) while `AXUIElement`/`CGWindowBounds`/`CGEvent` operate in logical points (`1470x956`). `t3nokvm` automatically scales logical coordinates to framebuffer pixels for RFB.
2. **Brokered Unlock Safety Guard**: `mac_unlock_session` permits typing the brokered password only when `CGSSessionScreenIsLocked == true` or `t3nokvm-macos inspect-focus` reports `available`, `verifiedCodeSignature`, `ownedByProtectedAuth`, and `isSecureTextField`. Protected auth ownership requires an Apple-anchored `SecCode` validity check, an allowlisted Apple bundle identifier, and an executable path under `/System/Library/`. An active prompt elsewhere on screen is not sufficient, and focus is re-checked before injection.

---

## 2. Explicit Remaining Limitations vs. a Physical Hardware KVM

On **current Apple Silicon Macs (macOS 26 Tahoe and macOS 27 Golden Gate)**, Apple's native pre-boot SSH (`apple_ssh_and_filevault`) closes the cold-boot FileVault gap over Ethernet/Wi-Fi. Only **3 real hardware-only boundaries** remain:

1. **Dead Network Stack (While macOS Is Running)**
   - If Wi-Fi/Ethernet dies completely, SSH and RFB cannot reach the machine until connectivity returns. `t3nokvm` mitigates this with bounded exponential-backoff RFB auto-reconnect (`1s -> 15s`) and an optional `--wifi-heal` Aqua watchdog mode that bounces wedged macOS Wi-Fi interfaces after sustained gateway loss.
   - *Note:* On a completely frozen kernel or frozen battery-powered MacBook, a plain USB-C hardware KVM cannot physically press the power button either; on AC-powered Mac minis/Studios, `t3nokvm`'s optional `mac_power_cycle` with a $15 Shelly/Tasmota smart plug covers hard power cycling.
2. **Pre-OS Screens: macOS Recovery Mode (`1TR`), Startup Options, and USB Mass-Storage OS Flashing**
   - Interacting with Recovery OS or mounting a bootable installer ISO over USB mass storage requires hardware. For Apple Silicon firmware revive/restore, a plain USB-C cable from a second Mac works via Apple Configurator (`cfgutil`).
3. **One-Time Physical Bootstrap (5 Seconds)**
   - Enabling Remote Login and Screen Sharing must be toggled once physically by the owner. This is intentional: macOS preserves owner authority so no remote software can silently take over a fresh Mac.

### Additional Caveat on Older macOS (macOS 15 Sequoia or Earlier)
4. **Cold-Boot FileVault Unlock on Pre-Tahoe Macs (macOS <= 15 or Intel)**
   - Before macOS 26 (Tahoe) on Apple Silicon, no SSH daemon runs in the FileVault pre-boot environment. Planned reboots work via `fdesetup authrestart`, but an unexpected power outage requires physical input, macOS 26+, or external hardware.

*(Biometric-only prompts like Apple Pay or hardware-presence Passkeys with no password fallback require physical touch on both `t3nokvm` and physical USB-C KVMs.)*
