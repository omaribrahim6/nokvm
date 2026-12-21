import type { Capability } from "../security/policy.js";

export type VerificationStatus = "pass" | "fail" | "blocked" | "skipped";

export interface VerificationScenario {
  id: string;
  title: string;
  category:
    | "baseline"
    | "protected-prompt"
    | "session-lock"
    | "keychain"
    | "filevault"
    | "resilience"
    | "headless-display";
  description: string;
  automated: boolean;
  requiresInteractiveMacSession: boolean;
}

export const VERIFICATION_SCENARIOS: VerificationScenario[] = [
  {
    id: "rfb-capture-and-baseline-ui",
    title: "Baseline RFB capture & standard app click",
    category: "baseline",
    description:
      "Connects over native macOS Screen Sharing (RFB Type 30 DH or VNC Type 2), captures PNG frame, and verifies cursor/key injection in a standard user window.",
    automated: true,
    requiresInteractiveMacSession: true,
  },
  {
    id: "pboard-hang-immunity-and-recovery",
    title: "Clipboard (pboard) hang immunity & recovery",
    category: "resilience",
    description:
      "Simulates a hung pasteboard daemon (SIGSTOP on pboard), verifies RFB capture and input continue without stalling, then recovers pboard without rebooting.",
    automated: true,
    requiresInteractiveMacSession: true,
  },
  {
    id: "keychain-status-unlock-and-hardening",
    title: "Keychain zero-exposure unlock & auto-lock hardening",
    category: "keychain",
    description:
      "Locks login.keychain-db, unlocks it via zero-exposure secret broker, verifies unlocked state, and checks RestoreMachineState=NO retention across RFB disconnect.",
    automated: true,
    requiresInteractiveMacSession: true,
  },
  {
    id: "security-agent-admin-prompt",
    title: "SecurityAgent admin authentication prompt",
    category: "protected-prompt",
    description:
      "Spawns an AuthorizationHost/SecurityAgent password sheet (osascript with administrator privileges), verifies visibility in RFB vs ScreenCaptureKit and input acceptance across backends.",
    automated: true,
    requiresInteractiveMacSession: true,
  },
  {
    id: "lock-screen-capture-and-unlock",
    title: "Lock Screen capture & brokered unlock",
    category: "session-lock",
    description:
      "Locks the macOS session, captures the lock screen via RFB, unlocks via zero-exposure brokered password, and verifies active desktop restoration + unlocked Keychain.",
    automated: true,
    requiresInteractiveMacSession: true,
  },
  {
    id: "rfb-disconnect-retention",
    title: "Disconnect without signing out or locking Keychain",
    category: "session-lock",
    description:
      "Connects via RFB, disconnects cleanly, waits 5 seconds, and verifies CGSSessionScreenIsLocked remains false and login.keychain-db stays unlocked.",
    automated: true,
    requiresInteractiveMacSession: true,
  },
  {
    id: "virtual-display-headless",
    title: "Persistent CGVirtualDisplay headless monitor",
    category: "headless-display",
    description:
      "Starts t3nokvm-macos virtual-display, verifies macOS enumerates it via SPDisplaysDataType, captures via RFB, and verifies it persists across RFB disconnect.",
    automated: true,
    requiresInteractiveMacSession: true,
  },
  {
    id: "filevault-status-and-preboot-readiness",
    title: "FileVault authrestart & macOS 26+ pre-boot SSH readiness",
    category: "filevault",
    description:
      "Checks FileVault state, macOS version, architecture, Remote Login status, and whether native Apple Silicon pre-boot SSH unlock (apple_ssh_and_filevault) is available.",
    automated: true,
    requiresInteractiveMacSession: false,
  },
];

const IMPLEMENTED_SCENARIO_IDS = new Set(VERIFICATION_SCENARIOS.map((scenario) => scenario.id));

export function resolveVerificationScenarioIds(requested?: string[]): string[] {
  if (requested === undefined) {
    const automatedIds = VERIFICATION_SCENARIOS.filter((scenario) => scenario.automated).map(
      (scenario) => scenario.id,
    );
    if (automatedIds.length === 0) {
      throw new Error("No automated verification scenarios are implemented.");
    }
    return automatedIds;
  }

  if (!Array.isArray(requested) || requested.length === 0) {
    throw new Error("At least one verification scenario ID must be requested.");
  }

  const unknown = Array.from(
    new Set(requested.filter((id) => !IMPLEMENTED_SCENARIO_IDS.has(id))),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Unknown or unimplemented verification scenario ID(s): ${unknown.join(", ")}. ` +
        `Implemented scenarios: ${VERIFICATION_SCENARIOS.map((scenario) => scenario.id).join(", ")}`,
    );
  }

  const manualOnly = Array.from(
    new Set(
      requested.filter(
        (id) => !VERIFICATION_SCENARIOS.find((scenario) => scenario.id === id)?.automated,
      ),
    ),
  );
  if (manualOnly.length > 0) {
    throw new Error(
      `Verification scenario ID(s) are manual-only and cannot run automatically: ${manualOnly.join(", ")}`,
    );
  }

  return Array.from(new Set(requested));
}

/** Every owner capability a verification run needs, enforced identically by MCP and CLI. */
export function requiredVerifyCapabilities(
  scenarioIds: string[],
  includeDestructive: boolean,
  hasLoginPasswordRef: boolean,
): Capability[] {
  const caps: Capability[] = ["protected-prompt"];
  if (scenarioIds.includes("virtual-display-headless")) caps.push("virtual-display");
  if (includeDestructive && scenarioIds.includes("pboard-hang-immunity-and-recovery")) {
    caps.push("service-recovery");
  }
  if (includeDestructive && hasLoginPasswordRef) {
    if (scenarioIds.includes("keychain-status-unlock-and-hardening")) caps.push("keychain");
    if (scenarioIds.includes("lock-screen-capture-and-unlock")) caps.push("unlock-session");
  }
  return caps;
}
