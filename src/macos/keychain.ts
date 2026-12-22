import { resolveSecret } from "../security/secrets.js";
import { shellQuote, type TargetExecutor } from "../transport/target.js";

export interface KeychainStatus {
  keychainPath: string;
  unlocked: boolean;
  lockOnSleep: boolean | null;
  timeoutSeconds: number | null;
  rawSettings: string;
}

function keychainPathExpr(kc: string): string {
  return kc.startsWith("~/")
    ? `"$HOME/"${shellQuote(kc.slice(2))}`
    : shellQuote(kc);
}

export async function getKeychainStatus(exec: TargetExecutor): Promise<KeychainStatus> {
  const kc = exec.target.keychainPath;
  const res = await exec.execShell(
    [
      `KC=${keychainPathExpr(kc)}`,
      'SETTINGS=$(security show-keychain-info "$KC" 2>&1); RC=$?',
      'echo "SETTINGS=$SETTINGS"',
      'if [ "$RC" -eq 0 ]; then echo "UNLOCKED=true"; else echo "UNLOCKED=false"; fi',
    ].join("; "),
  );

  const settingsMatch = res.stdout.match(/SETTINGS=(.*)/);
  const rawSettings = settingsMatch?.[1]?.trim() ?? res.stderr.trim();
  const unlocked = /UNLOCKED=true/.test(res.stdout);
  const lockOnSleep = /lock-on-sleep/i.test(rawSettings)
    ? true
    : rawSettings.length > 0
      ? false
      : null;
  const timeoutMatch = rawSettings.match(/timeout=(\d+)s/i);
  const timeoutSeconds = timeoutMatch ? Number.parseInt(timeoutMatch[1]!, 10) : null;

  return {
    keychainPath: kc,
    unlocked,
    lockOnSleep,
    timeoutSeconds,
    rawSettings,
  };
}

/**
 * Unlocks login.keychain-db strictly via the native zero-argv stdin helper
 * (`t3nokvm-macos keychain-unlock` -> `SecKeychainUnlock`).
 * Refuses to fall back to `security unlock-keychain -p`, which would expose
 * the password in process argv / `ps`.
 */
export async function unlockKeychain(
  exec: TargetExecutor,
): Promise<{ unlocked: boolean; message: string }> {
  if (exec.target.mode === "ssh" && exec.target.sshHostKeyStrict === false) {
    throw new Error(
      `Refusing to send keychain credentials over SSH for target "${exec.target.id}" with sshHostKeyStrict=false. Set sshHostKeyStrict: true first.`,
    );
  }
  const password = resolveSecret(
    exec.target.loginPasswordRef,
    `macOS login keychain password for ${exec.target.id}`,
  );
  const kc = exec.target.keychainPath;
  const helperPath = exec.target.macosHelperPath ?? "/usr/local/bin/t3nokvm-macos";

  const nativeRes = await exec.execShell(
    `if [ -x ${shellQuote(helperPath)} ]; then ${shellQuote(helperPath)} keychain-unlock --path ${shellQuote(kc)}; else exit 127; fi`,
    { stdin: password + "\n", timeoutMs: 12000, nonLogin: true },
  );

  if (nativeRes.exitCode === 127) {
    throw new Error(
      `Native helper "${helperPath}" is not installed or not executable on target "${exec.target.id}". ` +
        `Refusing to fall back to insecure \`security unlock-keychain -p\` (which leaks passwords in argv / ps). ` +
        `Install t3nokvm-macos on the target Mac using ./scripts/setup-macos-host.sh.`,
    );
  }

  if (nativeRes.exitCode === 0 && nativeRes.stdout.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(nativeRes.stdout.trim()) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const unlockedValue = record["unlocked"];
        const messageValue = record["message"];
        const statusValue = record["statusCode"];
        if (
          typeof unlockedValue === "boolean" &&
          typeof messageValue === "string" &&
          (statusValue === undefined || typeof statusValue === "number")
        ) {
          const statusOk = statusValue === undefined || statusValue === 0;
          if (unlockedValue && !statusOk) {
            return {
              unlocked: false,
              message: `Native keychain-unlock reported failure (status ${String(statusValue)}): ${messageValue}`,
            };
          }
          const unlocked = unlockedValue && statusOk;
          const scope =
            unlocked && exec.target.mode === "ssh"
              ? " macOS applies this only to this SSH login, which has now ended. For a Keychain prompt on the Mac's screen, unlock the prompt instead."
              : "";
          return { unlocked, message: messageValue + scope };
        }
      }
    } catch {
      // Fall through to fail-closed malformed response handling.
    }
    return {
      unlocked: false,
      message: `Native keychain-unlock returned malformed JSON output on target "${exec.target.id}".`,
    };
  }

  return {
    unlocked: false,
    message: `Native keychain-unlock failed: ${(nativeRes.stdout + " " + nativeRes.stderr).trim() || `exit ${nativeRes.exitCode}`}`,
  };
}

/**
 * Prevents macOS from locking the login keychain on sleep/idle/SSH disconnect.
 * Never passes passwords via CLI arguments (including refusing `security set-key-partition-list -k`).
 */
export async function hardenHeadlessKeychain(
  exec: TargetExecutor,
  _options?: unknown,
): Promise<{ ok: boolean; actions: string[]; details: string }> {
  const kc = exec.target.keychainPath;
  const actions: string[] = [];

  // Passing no -u/-l/-t flags disables both lock-on-sleep and inactivity auto-lock
  const resSettings = await exec.execShell(
    `KC=${keychainPathExpr(kc)}; /usr/bin/security set-keychain-settings "$KC"`,
    { timeoutMs: 10000 },
  );

  if (resSettings.exitCode !== 0) {
    return {
      ok: false,
      actions,
      details: `set-keychain-settings failed: ${resSettings.stderr.trim()}`,
    };
  }
  actions.push("Disabled keychain auto-lock timeout and lock-on-sleep");

  return {
    ok: true,
    actions,
    details: actions.join("; "),
  };
}
