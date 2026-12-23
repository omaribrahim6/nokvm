# Integrating `t3nokvm` with T3 Code

`t3nokvm` integrates directly with T3 Code's existing MCP server infrastructure (`stdio` transport). It works in two topologies:

1. **Local Mac**: T3 Code runs on the Mac itself -> `t3nokvm` connects to `127.0.0.1:5900` (native `screensharingd`) and local helpers.
2. **Remote Mac from Windows / Linux / another Mac** *(recommended for multi-machine T3 Code workflows)*: T3 Code runs on your main workstation (e.g., Windows or Linux) -> `t3nokvm` tunnels RFB (`127.0.0.1:5900`) and commands over SSH or Tailscale to one or more Macs!

---

## Step 1: One-Time Owner Setup on the Target Mac

On the MacBook / Mac mini you want to manage:

1. Open **System Settings > General > Sharing**:
   - Turn **Remote Login** (SSH) **ON** (allow your user account).
   - Turn **Screen Sharing** **ON** (macOS's native RFB Type 30 Diffie-Hellman auth works with your macOS username and password, with no insecure legacy VNC password required).
2. Run the bootstrap script from this repo on the Mac:
   ```bash
   ./scripts/setup-macos-host.sh
   ```
   This disables `RestoreMachineState` (fixing disconnect locks), disables `login.keychain-db` auto-lock, builds `t3nokvm-macos` (Swift helper for ScreenCaptureKit, AX prompt inspection, and `CGVirtualDisplay`), and checks macOS 26+ pre-boot FileVault SSH readiness.
3. *(Optional, for hardware-tier virtual HID testing)* Install [`Karabiner-DriverKit-VirtualHIDDevice`](https://github.com/pqrs-org/Karabiner-DriverKit-VirtualHIDDevice/releases) and build `native/macos-vhid` (see [`native/macos-vhid/README.md`](../native/macos-vhid/README.md)).

---

## Step 2: Configure `t3nokvm` on Your T3 Code Host

Build and link `t3nokvm` once (`npm ci` builds `dist/`, `npm link` puts `t3nokvm` on your PATH; without the link, use `node dist/cli.js` in place of `t3nokvm`):

```bash
npm ci && npm link
```

`t3nokvm` signs in to the Mac with an SSH key. Add yours once, which also saves the Mac's host key (`ssh-keygen` makes a key if you have none):

```bash
ssh-copy-id yourmacuser@192.168.1.42
```

Initialize your target Mac profile (example for a MacBook reachable over LAN or Tailscale):

```bash
t3nokvm init \
  --target macbook \
  --host 192.168.1.42 \
  --user yourmacuser \
  --policy owner-approved
```

By default, `init` enables strict SSH host key verification (`sshHostKeyStrict: true`), refuses legacy RFB auth downgrades (`rfbAllowInsecureAuth: false`), and stores a macOS Keychain secret ref on macOS or a `0600` secret file ref (`~/.config/t3nokvm/macbook.secret`) on Linux/Windows instead of an environment variable. `init` stores the path reference only; it does not create or chmod the secret file, and POSIX file modes are advisory on Windows (restrict with Windows ACLs).

Store your login password in macOS Keychain (recommended on macOS):

```bash
security add-generic-password -U -s t3nokvm -a yourmacuser -w
```

Or on Linux, save it to a file that only you can read. The input is hidden, and the password never appears in shell history or process arguments (`init` prints this command with your exact path):

```bash
(umask 077; trap 'stty echo' EXIT; printf 'Mac password: '; stty -echo; IFS= read -r pw; echo; printf '%s\n' "$pw" > "$HOME/.config/t3nokvm/macbook.secret")
```

On Windows, use PowerShell with hidden input, then restrict the file to your account (`init` prints this recipe with your exact path):

```powershell
$p = "$HOME\.config\t3nokvm\macbook.secret"
$pw = Read-Host -AsSecureString 'Mac password'
[IO.File]::WriteAllText($p, [Net.NetworkCredential]::new('', $pw).Password)
icacls $p /inheritance:r /grant:r "$($env:USERNAME):R"
```

Verify connectivity, host health, and secret safety:

```bash
t3nokvm doctor --target macbook
```

---

## Step 3: Register `t3nokvm` in T3 Code MCP

Print the exact T3 Code MCP server registration payload:

```bash
t3nokvm print-t3-config
```

In T3 Code, register it via `t3_mcp_server_update` (or your T3 Code MCP settings UI). `print-t3-config` intentionally omits password environment variables so secrets stay in macOS Keychain or a `0600` secret file instead of process environments shared with agents. Sample output (your path will differ):

```json
{
  "name": "t3nokvm",
  "server": {
    "enabled": true,
    "command": "node",
    "args": ["/absolute/path/to/t3nokvm/dist/cli.js", "mcp"]
  }
}
```

---

## Step 4: Live Web KVM & Owner Approval Console (Loopback-Only by Default)

Launch the built-in zero-dependency web console from an interactive terminal to view and click the Mac screen directly inside T3 Code's preview panel, grant scoped per-capability leases, heal `pboard`, and engage the instant Kill Switch:

```bash
t3nokvm ui --target macbook --port 4777
```

The console binds to loopback (`127.0.0.1`, `::1`, or `localhost`) by default and refuses plain HTTP on non-loopback interfaces unless `--unsafe-allow-non-loopback` is explicitly passed. To reach the console remotely from another workstation or phone, tunnel over SSH or publish over HTTPS via Tailscale Serve:

```bash
# Option A: SSH local port forwarding from your laptop
ssh -L 4777:127.0.0.1:4777 youruser@workstation

# Option B: Tailscale Serve HTTPS (keeps t3nokvm bound to 127.0.0.1)
tailscale serve --https=443 http://127.0.0.1:4777
```

When launching `t3nokvm ui` from a non-interactive script/service, stdout token printing is blocked to avoid casual token scraping; pass `--token-file /path/to/ui.token` (written with mode `0600` on POSIX; Windows relies on user ACLs) instead. Honest limit: TTY detection is not a security boundary against a local process that can allocate a PTY; use separate OS user accounts for untrusted agents. The owner cookie is `HttpOnly; SameSite=Strict` and only gets `Secure` when HTTPS cookie mode is explicitly configured, so only publish the console over Tailscale Serve HTTPS (not plain HTTP).

You can also install the bundled T3 Code agent skill from `skills/t3nokvm/SKILL.md` so agents automatically follow the verified unblock loop.

---

## Step 5: Choose How Much Your Agent Asks

Each Mac has its own policy mode. `init` asks once for a new Mac, and you can change it at any time:

```bash
t3nokvm policy full-access --target mini        # the agent does everything without asking
t3nokvm policy owner-approved --target macbook  # the agent needs a lease for anything that changes the Mac
t3nokvm policy --target mini                    # show the current mode
```

| Mode | What agents may do without asking |
| --- | --- |
| `full-access` | Everything, including unlocking the Mac and answering administrator prompts. Treat it as administrator access to that Mac. |
| `standard` | Look, click and type. Protected prompts and passwords need a lease. |
| `owner-approved` (default) | Look. Everything else needs a lease. |
| `observe` | Look. Nothing else is possible. |

In every mode the agent never sees your password, your Mac password is only typed into the Lock Screen or a verified macOS prompt, `t3nokvm kill` stops everything, and actions are logged.

- Switching a Mac to `full-access` needs an interactive terminal (plus Touch ID when `t3nokvm-macos` is installed on the controller), like `grant` does. After that nothing asks.
- `full-access` was called `autonomous-lab` before 2026-12-23. The old name still works.
- With the root-owned policy from `install-owner-boundary.sh`, the mode in `/var/db/t3nokvm/policy.json` applies to every Mac and per-Mac modes are ignored.

### Leases and the kill switch

In the default `owner-approved` policy mode:
- Agents can always call read-only tools (`mac_status`, `mac_screenshot`, `mac_inspect_prompts`).
- Any mutating or protected action (`mac_click`, `mac_move`, `mac_scroll`, `mac_drag`, `mac_type`, `mac_key`, `mac_unlock_session`, `mac_app_login`, `mac_keychain_unlock`, `mac_filevault_unlock`) is **denied** until you grant a scoped, time-boxed lease locally from an interactive terminal (with Touch ID / macOS owner auth when `t3nokvm-macos` is installed; non-interactive owner automation uses a separate root-owned owner auth token file, never the signing key). Web UI `/api/grant` and `/api/unkill` require the owner session token/cookie and do not prompt for Touch ID.
- Honest warning: `standard` policy mode allows raw `input` (keyboard/mouse) without a lease, which can drive Spotlight or Terminal; use `owner-approved` for autonomous agents.

```bash
# Allow scoped protected-prompt & unlock actions on "macbook" for 15 minutes (max TTL: 60m; wildcard capabilities and target "*" are rejected)
t3nokvm grant --target macbook --cap protected-prompt,unlock-session --minutes 15 --reason "Xcode build session"

# Revoke all active leases immediately
t3nokvm revoke

# Emergency kill switch (blocks ALL MCP/CLI/UI actions, including observe, and writes the root-owned system KILL when permitted)
t3nokvm kill --reason "Manual takeover"
t3nokvm unkill
```

---

## Optional: Let Your Agent Sign In to Mac Apps

Save a password for one app, and your agent can sign in to it without seeing the password:

```bash
t3nokvm app-login add --name vpn --app "/Applications/Example VPN.app" --target mini
t3nokvm app-login --target mini                 # list saved logins
t3nokvm app-login remove --name vpn --target mini
```

`add` reads the app's code signature from the Mac and prints how to save the password. Use `--password-op "op://Vault/Item/password"` to read it from 1Password instead. The signature stays the same across the app's updates, so you do this once.

The agent clicks the password field and calls `mac_app_login`. If another app is in front, or the focused field is not a password field, nothing is typed. In `owner-approved` and `standard` mode it needs an `app-login` lease; in `full-access` it does not.

Browsers are refused, because t3nokvm cannot tell which website would receive the password. An app with a "show password" button can reveal the password on screen after it is typed.

---

## Optional: Test Your App's Permission Prompts

See what your app does when a user clicks Don't Allow, without clicking anything yourself:

```bash
t3nokvm test-permissions --app "/Applications/Example.app" --target mini
```

It resets the app's permissions, opens the app, and presses Don't Allow on every prompt. Then it repeats with Allow. The report lists what macOS recorded for each permission and whether the app was still running, with a screenshot of every prompt. The command exits with an error when an answer was recorded wrongly or the app quit, so it also works in a script. Agents use `mac_test_permissions`.

To find out what changed since an earlier run, for example after a macOS update, add `--baseline path/to/report.json`. The command then lists every difference and exits with an error if there is one.

- **It quits the app** without saving, and resets the app's permissions again at the end. Use a test Mac or a test build if that matters.
- It answers the prompts the app opens by itself. It stops when no new prompt appears for 8 seconds; use `--wait 60` if someone, or your agent, has to click through the app first.
- Screen Recording and Accessibility can only be allowed in System Settings. The report marks them, and the prompt is closed with Deny both times.
- For Automation (controlling another app), macOS logs that the prompt was answered but not how. The report marks it as not verified.
- Location and Notifications are not covered: macOS asks for them in another way (checked on macOS 15.8.3 and 26.7.3, 2026-12-23).
- The Mac's own user must be signed in at its screen. On a second user's Screen Sharing desktop, macOS closes these prompts at once, and the report says so.
- It needs an administrator account on the Mac, because macOS only lets those read the log of permission answers.

---

## Step 6: Run Empirical Verification on Your MacBook

```bash
t3nokvm verify --target macbook --out ./verify-reports/macbook
```

Add `--include-destructive` to also run the live Lock Screen suspend + brokered unlock, `pboard` hang, and Keychain lock/unlock tests. Inspect `./verify-reports/macbook/report.md` and `report.json` for full evidence and before/after PNG artifacts.

---

## Complete MCP Tool Reference (21 Tools)

| Tool | Purpose |
| --- | --- |
| `mac_status` | Host health (`screensharingd`, `pboard`, Keychain, FileVault, active prompts, policy/kill switch) |
| `mac_screenshot` | PNG capture over native RFB (works at Lock Screen/LoginWindow) or ScreenCaptureKit |
| `mac_inspect_prompts` | Detect open `SecurityAgent`, TCC, Keychain, and System Settings prompts + AX button coords |
| `mac_drag` | Drag from one point to another over `rfb`: select text, move windows, drag files, move sliders |
| `mac_click` / `mac_move` / `mac_scroll` | Pointer actions routed via `rfb`, `driverkit`, or `cgevent` (auto-scales Retina coords) |
| `mac_type` / `mac_key` | Keyboard text & macOS shortcuts (`cmd+space`, `escape`, `return`) |
| `mac_unlock_session` | Zero-exposure brokered unlock for Lock Screen, LoginWindow, or `SecurityAgent` (safety guard requires Lock Screen or `SecCode`-verified Apple-signed secure text field focus) |
| `mac_app_login` | Type a saved password into the one app it was saved for, checked by code signature |
| `mac_keychain_unlock` | Brokered `login.keychain-db` unlock via zero-argv Swift `SecKeychainUnlock` over stdin + auto-lock settings (`security set-key-partition-list` remains a manual interactive step) |
| `mac_filevault_unlock` | Status, macOS 26+ Apple Silicon pre-boot SSH unlock, or `fdesetup authrestart` |
| `mac_recover_services` | Restart hung `pboard` / `screensharingd`, set `RestoreMachineState=NO`, start `caffeinate` |
| `mac_virtual_display` | Manage persistent headless `CGVirtualDisplay` (replaces HDMI dummy plugs) |
| `mac_clipboard` | Explicit, 2-second timeout-isolated clipboard push/pull (never stalls RFB) |
| `mac_wake_on_lan` | Send UDP Wake-on-LAN magic packets to wake a sleeping Mac |
| `mac_power_status` | Inspect/configure `pmset autorestart`, `womp`, `restartfreeze`, and Apple LOM eligibility |
| `mac_power_cycle` | Optional smart-plug hard power cycle (Shelly Gen2, Tasmota, Home Assistant, `generic-http` webhook with receiver-managed restore) with 120s cooldown |
| `mac_test_permissions` | Press Don't Allow, then Allow, on every permission prompt an app opens, and report what macOS recorded |
| `mac_verify_prompts` | Run the empirical verification harness and write Markdown + JSON evidence reports |
