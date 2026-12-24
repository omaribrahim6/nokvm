---
name: t3nokvm
description: Unblock macOS permission prompts, unlock Lock Screen/Keychain/FileVault, heal hung pboard/Screen Sharing, and control remote Macs through T3 Code MCP without a hardware KVM.
---

# `t3nokvm` Agent Operating Guide (T3 Code)

Use the `t3nokvm` MCP server whenever a task on a macOS machine stalls on a system prompt, locked screen, locked Keychain, hung clipboard daemon (`pboard`), headless display issue, or post-reboot FileVault prompt.

## Core Rules
1. **Never ask the user to paste their macOS password into chat.** Use `mac_unlock_session`, `mac_keychain_unlock`, or `mac_filevault_unlock` so credentials stay inside the owner's local secret broker.
2. **Respect owner authorization.** `mac_status` reports the Mac's `policyMode`. In `full-access` the owner has already said yes to everything: act without asking for grants. Never change the policy mode yourself. If a tool returns `Policy denied`, tell the user the exact `t3nokvm grant` command (or tell them to click **Grant Prompts 15m** in `t3nokvm ui`, which grants a 15-minute `protected-prompt` lease) instead of retrying in a loop.
3. **Always verify dismissal.** After clicking or unlocking a protected prompt, call `mac_inspect_prompts` or `mac_screenshot` to confirm the prompt actually cleared.
4. **Prompt escalation is server-side.** Input tools do not accept an agent-supplied escalation flag. The server inspects protected prompts automatically and requires an active `protected-prompt` lease when a verified Apple system prompt is active or inspection is unavailable.

## Standard Unblock Loop
1. Call `mac_status` (or `mac_inspect_prompts`) to check:
   - Whether `pboardHealthy` is `false` -> call `mac_recover_services` (`restartPboard: true`) immediately.
   - Whether `screenLocked` is `true` -> call `mac_unlock_session`.
   - Whether a protected prompt (`SecurityAgent`, `UserNotificationCenter`, `CoreServicesUIAgent`, `CoreAuthUI`, Keychain) is open.
2. Call `mac_screenshot` to view the dialog and confirm button coordinates.
   - By default the image is downscaled to logical size (`imageCoordinateSpace: "logical"`), so image pixels are exactly the coordinates `mac_click`, `mac_move`, `mac_scroll` and `mac_drag` expect.
   - With several monitors the image shows the whole desktop, and `displays` lists where each screen is in it. Areas that no screen covers are black. `preferScreenCaptureKit` captures only the main screen.
   - Pass `fullResolution: true` only when you need Retina detail; the image is then in framebuffer pixels (`imageCoordinateSpace: "framebuffer"`, size in `framebufferWidth`/`framebufferHeight`), so pass `coordinateSpace: "framebuffer"` to `mac_click`, `mac_move` and `mac_scroll` when using coordinates read from it.
3. For password-protected dialogs (`SecurityAgent`, Lock Screen, Keychain Access password prompt, Privacy & Security "Use Password..." sheet):
   - If a Touch ID sheet shows **"Use Password..."**, send `mac_key` (`shortcut: "return"`) or click **"Use Password..."** first.
   - Only answer a prompt you expected. `requestedBy` in the result names the program that opened it; tell the user if it is not one you started.
   - Then call `mac_unlock_session` (which enforces a built-in safety guard: it refuses to type unless the screen is locked or focus is a secure text field owned by a `SecCode`-verified Apple system auth process).
4. For TCC consent dialogs (`Allow` / `Don't Allow`) or Keychain `Allow`/`Always Allow`/`Deny` buttons:
   - Call `mac_click` (routes over native RFB `screensharingd` or DriverKit VirtualHID, bypassing `CGEvent` synthetic-click drops). If a verified protected prompt is active, the server requires a `protected-prompt` lease and returns `Policy denied` until the owner grants one.
5. To sign in to a Mac app listed under `appLogins` in `mac_status`: type the username with `mac_type`, click the password field, then call `mac_app_login` with that name. Never click "show password" afterwards.
6. To test how an app handles permission prompts, call `mac_test_permissions` with its path. It quits the app and resets its permissions, so ask first if the app is one the user works in.
7. If `codesign` or Xcode hangs over SSH waiting on Keychain:
   - Call `mac_keychain_unlock` (`harden: true`). The unlock uses zero-argv Swift `SecKeychainUnlock` over stdin; `security set-key-partition-list` is a manual interactive step and is not run for you.
8. If a headless Mac mini lacks a display or drops WindowServer on disconnect:
   - Call `mac_virtual_display` (`action: "start"`, `width: 1920`, `height: 1080`, `hiDpi: true`).
