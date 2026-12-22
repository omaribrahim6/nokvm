import type { FileVaultStatus } from "./macos/filevault.js";
import type { MacHealthReport } from "./macos/health.js";
import type { KeychainStatus } from "./macos/keychain.js";
import type { LeasesIntegrityStatus } from "./security/policy.js";

export interface DoctorInput {
  target: string;
  health: MacHealthReport;
  /** Why signing in to Screen Sharing failed, null when it worked, undefined when not tried. */
  screenSharingError?: string | null;
  overSsh: boolean;
  keychain: KeychainStatus | { error: string };
  filevault: FileVaultStatus | { error: string };
  leasesIntegrity: LeasesIntegrityStatus;
  killSwitchActive: boolean;
  securityWarnings: string[];
}

type Level = "OK" | "WARN" | "FAIL";

/** Human-readable `t3nokvm doctor` checklist; `failed` drives a non-zero exit code. */
export function formatDoctorChecklist(input: DoctorInput): { lines: string[]; failed: boolean } {
  const checks: Array<[Level, string]> = [];
  const { health } = input;

  checks.push(
    health.rfbListening
      ? ["OK", "Screen Sharing (RFB) is listening"]
      : ["FAIL", "Screen Sharing (RFB) is not listening. Enable System Settings > General > Sharing > Screen Sharing."],
  );
  if (input.screenSharingError !== undefined) {
    checks.push(
      input.screenSharingError === null
        ? ["OK", "Screen Sharing accepts the saved Mac password"]
        : ["FAIL", `Could not sign in to Screen Sharing: ${input.screenSharingError}`],
    );
  }
  checks.push(
    health.pboardHealthy
      ? ["OK", "Clipboard daemon (pboard) responds"]
      : ["FAIL", "Clipboard daemon (pboard) did not respond. Run `t3nokvm recover`."],
  );
  checks.push(
    health.restoreMachineState === "0" || health.restoreMachineState === "false"
      ? ["OK", "RestoreMachineState is disabled (disconnect will not re-lock)"]
      : ["WARN", "RestoreMachineState is not disabled; disconnecting Screen Sharing may re-lock the Mac. Run `t3nokvm recover --restore-state`."],
  );
  checks.push(
    health.macosHelperAvailable
      ? ["OK", "t3nokvm-macos helper is installed"]
      : ["WARN", "t3nokvm-macos helper is missing: password-field focus checks, prompt button positions and virtual displays are off. Screen, input, prompt detection and password prompts still work. Run scripts/setup-macos-host.sh on the Mac."],
  );

  if ("error" in input.keychain) {
    checks.push(["WARN", `Keychain status unavailable: ${input.keychain.error}`]);
  } else {
    checks.push(
      input.keychain.unlocked
        ? ["OK", "Login keychain is unlocked"]
        : input.overSsh
          ? ["OK", "Login keychain is locked for this SSH login, as macOS does for every new one. This says nothing about apps on the Mac's desktop."]
          : ["WARN", "Login keychain is locked. Run `t3nokvm keychain`."],
    );
  }

  if ("error" in input.filevault) {
    checks.push(["WARN", `FileVault status unavailable: ${input.filevault.error}`]);
  } else {
    checks.push([
      "OK",
      `FileVault ${input.filevault.enabled ? "on" : "off"}, authrestart ${input.filevault.supportsAuthRestart ? "supported" : "unsupported"}, pre-boot SSH ${input.filevault.prebootSshSupported ? "supported" : "unsupported"}`,
    ]);
  }

  checks.push(
    input.leasesIntegrity.valid
      ? ["OK", `Lease file integrity: ${input.leasesIntegrity.reason}`]
      : ["FAIL", `Lease file integrity check failed: ${input.leasesIntegrity.reason}`],
  );
  if (input.killSwitchActive) {
    checks.push(["WARN", "Kill switch is active; agent control is blocked. Run `t3nokvm unkill` to resume."]);
  }
  for (const warning of input.securityWarnings) {
    checks.push(["WARN", warning]);
  }

  const lines = [
    `t3nokvm doctor: ${input.target} (${health.hostname}, macOS ${health.macosVersion} ${health.arch})`,
    ...checks.map(([level, text]) => `${`[${level}]`.padEnd(6)} ${text}`),
    "Run `t3nokvm doctor --json` for full details.",
  ];
  return { lines, failed: checks.some(([level]) => level === "FAIL") };
}
