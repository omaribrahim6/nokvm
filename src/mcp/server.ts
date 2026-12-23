import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { BackendTypeSchema, type T3NoKVMConfig } from "../config/schema.js";
import {
  getAuditLogPath,
  getKillSwitchPath,
  getLeasesPath,
  getOwnerKeyPath,
  getOwnerPublicKeyPath,
  getSystemKillSwitchPath,
  loadConfig,
  policyModeFor,
  resolveTarget,
} from "../config/store.js";
import {
  captureScreenshot,
  manageVirtualDisplay,
  performBrokeredUnlock,
  performClick,
  performDrag,
  performKeyShortcut,
  performMove,
  performScroll,
  performTypeText,
} from "../macos/backends.js";
import { performAppLogin } from "../macos/app-login.js";
import { pullMacClipboard, pushMacClipboard } from "../macos/clipboard.js";
import {
  getFileVaultStatus,
  triggerAuthenticatedReboot,
  unlockPrebootFileVaultOverSsh,
} from "../macos/filevault.js";
import { inspectMacHealth, recoverMacServices } from "../macos/health.js";
import {
  getKeychainStatus,
  hardenHeadlessKeychain,
  unlockKeychain,
} from "../macos/keychain.js";
import {
  configureMacPowerResilience,
  inspectMacPowerCapabilities,
} from "../macos/power.js";
import {
  inspectPromptPositions,
  type FocusInspectionResult,
  type PromptInspectionResult,
} from "../macos/prompts.js";
import { executePowerCycle } from "../power/provider.js";
import { sendWakeOnLan } from "../power/wol.js";
import { DEFAULT_DRAG_MS, MAX_DRAG_MS, MAX_SCROLL_DELTA } from "../rfb/client.js";
import { AuditLogger } from "../security/audit.js";
import { enforceInputGuard } from "../security/input-guard.js";
import { PolicyEngine, type Capability } from "../security/policy.js";
import { inspectTargetSecretWarnings } from "../security/secrets.js";
import { RfbPool } from "../transport/rfb-pool.js";
import { TargetExecutor, type RfbConnections } from "../transport/target.js";
import { PERMISSION_TEST_WAIT_SECONDS, runPermissionTest } from "../verify/permission-test.js";
import { runMacVerificationSuite } from "../verify/runner.js";
import {
  requiredVerifyCapabilities,
  resolveVerificationScenarioIds,
} from "../verify/scenarios.js";

export interface CreateServerOptions {
  config?: T3NoKVMConfig;
  actor?: string;
  inspectPrompts?: (exec: TargetExecutor) => Promise<PromptInspectionResult>;
  inspectFocus?: (exec: TargetExecutor) => Promise<FocusInspectionResult>;
  /** Keeps Screen Sharing connections open between tool calls. Without it every call reconnects. */
  rfbConnections?: RfbConnections;
}

const CoordinateSpaceArg = z
  .enum(["logical", "framebuffer"])
  .optional()
  .describe(
    "Coordinate system: 'logical' (points measured from the top-left corner of the whole desktop, which are the pixels of a default mac_screenshot; covers every monitor) or 'framebuffer' (raw Retina pixels, as in mac_screenshot with fullResolution: true)",
  );

function isPathInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function assertNoSymlinkComponents(base: string, targetPath: string): void {
  const rel = relative(base, targetPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return;
  }
  let current = base;
  for (const segment of rel.split(/[\\/]+/).filter(Boolean)) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("Invalid outputDir: path must not contain symlinks.");
    }
  }
}

function resolveSafeVerificationOutputDir(
  outputDir: string | undefined,
  targetId: string,
): string {
  const raw = outputDir ?? join("verify-reports", `${targetId}-${Date.now()}`);
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("Invalid outputDir: must be a non-empty path.");
  }
  if (raw.includes("\0")) {
    throw new Error("Invalid outputDir: must not contain NUL bytes.");
  }
  if (raw.split(/[\\/]+/).some((segment) => segment === "..")) {
    throw new Error("Invalid outputDir: path traversal ('..') is not allowed.");
  }

  const cwdLogical = resolvePath(process.cwd());
  const tmpLogical = resolvePath(tmpdir());
  const resolved = isAbsolute(raw) ? resolvePath(raw) : resolvePath(cwdLogical, raw);

  const roots = [cwdLogical, tmpLogical].map((logical) => {
    let real = logical;
    try {
      real = realpathSync(logical);
    } catch {
      // Fall back to the resolved path when the root cannot be canonicalized.
    }
    return { logical, real };
  });

  const matchedRoot = roots.find(
    (root) => isPathInside(root.logical, resolved) || isPathInside(root.real, resolved),
  );
  if (!matchedRoot) {
    throw new Error(
      "Invalid outputDir: must resolve inside the current working directory or the OS temporary directory.",
    );
  }

  const walkBase = isPathInside(matchedRoot.logical, resolved)
    ? matchedRoot.logical
    : matchedRoot.real;
  assertNoSymlinkComponents(walkBase, resolved);

  try {
    const targetStat = lstatSync(resolved);
    if (targetStat.isSymbolicLink()) {
      throw new Error("Invalid outputDir: path must not contain symlinks.");
    }
    if (!targetStat.isDirectory()) {
      throw new Error("Invalid outputDir: path exists and is not a directory.");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  let existingAncestor = resolved;
  while (!existsSync(existingAncestor)) {
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) {
      break;
    }
    existingAncestor = parent;
  }
  const realAncestor = realpathSync(existingAncestor);
  if (!isPathInside(matchedRoot.real, realAncestor)) {
    throw new Error("Invalid outputDir: resolved path escapes the allowed directory.");
  }

  return resolved;
}

function sanitizeSecurityWarnings(warnings: string[]): string[] {
  const safe: string[] = [];
  const seen = new Set<string>();
  for (const warning of warnings) {
    let safeMessage: string;
    if (/\benv\b|environment/i.test(warning)) {
      safeMessage =
        "Security warning: an environment variable secret reference is configured. Environment variables expose credentials to child processes and co-located agents. Prefer macOS Keychain, 1Password, or an owner-only file secret reference.";
    } else if (/\bfile\b|chmod|mode\s+0?[0-7]+/i.test(warning)) {
      safeMessage =
        "Security warning: a file secret reference has overly permissive filesystem permissions. Restrict the secret file to owner-only mode 0600.";
    } else {
      safeMessage =
        "Security warning: a configured secret reference should be hardened. Prefer macOS Keychain, 1Password, or an owner-only file secret reference.";
    }
    if (!seen.has(safeMessage)) {
      seen.add(safeMessage);
      safe.push(safeMessage);
    }
  }
  return safe;
}

function createPolicy(config: T3NoKVMConfig, targetId: string): PolicyEngine {
  return new PolicyEngine(
    policyModeFor(config, targetId),
    getKillSwitchPath(config),
    getLeasesPath(config),
    {
      systemKillSwitchFile: getSystemKillSwitchPath(config),
      ownerKeyFile: getOwnerKeyPath(config),
      ownerPublicKeyFile: getOwnerPublicKeyPath(config),
    },
  );
}

export function createNoKvmMcpServer(options: CreateServerOptions = {}): McpServer {
  const getConfig = () => options.config ?? loadConfig();
  const actor = options.actor ?? "t3-code-agent";

  const server = new McpServer({
    name: "t3nokvm",
    version: "0.3.0",
  });

  function guard(
    capability: Capability,
    action: string,
    targetId: string | undefined,
    metadata?: Record<string, unknown>,
  ): {
    config: T3NoKVMConfig;
    exec: TargetExecutor;
    audit: AuditLogger;
    policy: PolicyEngine;
  } {
    const config = getConfig();
    const target = resolveTarget(config, targetId);
    const policy = createPolicy(config, target.id);
    const audit = new AuditLogger(getAuditLogPath(config));

    const decision = policy.evaluate(capability, target.id);
    if (!decision.allowed) {
      audit.record({
        actor,
        target: target.id,
        action,
        capability,
        decision: "deny",
        reason: decision.reason,
        metadata,
      });
      throw new Error(`Policy denied "${action}": ${decision.reason}`);
    }

    audit.record({
      actor,
      target: target.id,
      action,
      capability,
      decision: "allow",
      reason: decision.reason,
      metadata,
    });

    return { config, exec: new TargetExecutor(target, options.rfbConnections), audit, policy };
  }

  /** Server-side fail-closed guard for ALL input tools (shared with the CLI). */
  async function guardInput(
    action: string,
    targetId: string | undefined,
    metadata?: Record<string, unknown>,
  ): Promise<{ exec: TargetExecutor; protectedActive: boolean }> {
    const config = getConfig();
    const exec = new TargetExecutor(resolveTarget(config, targetId), options.rfbConnections);
    const { protectedActive } = await enforceInputGuard(
      {
        actor,
        exec,
        policy: createPolicy(config, exec.target.id),
        audit: new AuditLogger(getAuditLogPath(config)),
        inspectPrompts: options.inspectPrompts,
        inspectFocus: options.inspectFocus,
      },
      action,
      metadata,
    );
    return { exec, protectedActive };
  }

  // 1. mac_status
  server.tool(
    "mac_status",
    "Inspect macOS host health: Screen Sharing/RFB, pboard clipboard daemon, Keychain lock state, FileVault pre-boot SSH readiness, active protected prompts, policy mode, and kill switch status.",
    {
      target: z.string().optional().describe("Configured target Mac ID (defaults to config.defaultTarget)"),
    },
    async ({ target }) => {
      const { exec, policy } = guard("observe", "mac_status", target);
      const [health, keychain, filevault, prompts] = await Promise.all([
        inspectMacHealth(exec),
        getKeychainStatus(exec).catch((e) => ({ error: String(e) })),
        getFileVaultStatus(exec).catch((e) => ({ error: String(e) })),
        inspectPromptPositions(exec).catch((e) => ({ error: String(e) })),
      ]);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                target: exec.target.id,
                appLogins: Object.keys(exec.target.appLogins),
                policyMode: policy.mode,
                killSwitchActive: policy.isKilled(),
                activeLeases: policy.listActiveLeases(),
                leasesIntegrity: policy.verifyLeasesIntegrity(),
                securityWarnings: sanitizeSecurityWarnings(
                  inspectTargetSecretWarnings(exec.target),
                ),
                health,
                keychain,
                filevault,
                prompts,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // 2. mac_screenshot
  server.tool(
    "mac_screenshot",
    "Capture the macOS display as PNG via native Screen Sharing RFB (works at LoginWindow, Lock Screen, and when pboard is hung) or ScreenCaptureKit, plus detected protected prompts.",
    {
      target: z.string().optional(),
      preferScreenCaptureKit: z
        .boolean()
        .optional()
        .describe("Use ScreenCaptureKit via t3nokvm-macos helper when available instead of RFB"),
      fullResolution: z
        .boolean()
        .optional()
        .describe(
          "Return raw Retina framebuffer pixels instead of the default logical-size image (whose pixels are mac_click's default 'logical' coordinates)",
        ),
    },
    async ({ target, preferScreenCaptureKit, fullResolution }) => {
      const { exec } = guard("observe", "mac_screenshot", target, {
        preferScreenCaptureKit: Boolean(preferScreenCaptureKit),
        fullResolution: Boolean(fullResolution),
      });
      const [capture, prompts] = await Promise.all([
        captureScreenshot(exec, Boolean(preferScreenCaptureKit), !fullResolution),
        inspectPromptPositions(exec).catch(() => null),
      ]);

      return {
        content: [
          {
            type: "image",
            data: capture.pngBase64,
            mimeType: "image/png",
          },
          {
            type: "text",
            text: JSON.stringify(
              {
                backendUsed: capture.backendUsed,
                width: capture.width,
                height: capture.height,
                imageCoordinateSpace: capture.imageCoordinateSpace,
                framebufferWidth: capture.framebufferWidth,
                framebufferHeight: capture.framebufferHeight,
                logicalWidth: capture.logicalWidth,
                logicalHeight: capture.logicalHeight,
                scaleFactor: capture.scaleFactor,
                displays: capture.displays,
                desktopName: capture.desktopName,
                prompts,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // 3. mac_inspect_prompts
  server.tool(
    "mac_inspect_prompts",
    "Detect active macOS protected prompts (SecurityAgent, TCC CoreServicesUIAgent, Keychain dialogs, System Settings privacy sheets, LoginWindow) and return button coordinates when readable.",
    {
      target: z.string().optional(),
    },
    async ({ target }) => {
      const { exec } = guard("observe", "mac_inspect_prompts", target);
      const result = await inspectPromptPositions(exec);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 4. mac_click
  server.tool(
    "mac_click",
    "Click at (x, y) on the macOS screen using RFB (screensharingd), DriverKit VirtualHID (Karabiner), or CGEvent. Server-side fail-closed prompt inspection automatically requires a protected-prompt lease whenever a protected prompt is active or inspection is unavailable.",
    {
      target: z.string().optional(),
      x: z.number().describe("Horizontal pixel coordinate"),
      y: z.number().describe("Vertical pixel coordinate"),
      button: z.enum(["left", "middle", "right"]).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
      backend: BackendTypeSchema.optional(),
      coordinateSpace: CoordinateSpaceArg,
    },
    async ({ target, x, y, button, clickCount, backend, coordinateSpace }) => {
      const { exec, protectedActive } = await guardInput("mac_click", target, {
        x,
        y,
        button: button ?? "left",
        clickCount: clickCount ?? 1,
        backend: backend ?? "auto",
        coordinateSpace: coordinateSpace ?? "logical",
      });

      const res = await performClick(exec, {
        x,
        y,
        button,
        clickCount,
        backend,
        coordinateSpace,
        isProtectedContext: protectedActive,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 5. mac_move
  server.tool(
    "mac_move",
    "Move the macOS cursor to (x, y). Escalates to requiring a protected-prompt lease when a protected prompt is active or prompt inspection is unavailable.",
    {
      target: z.string().optional(),
      x: z.number(),
      y: z.number(),
      backend: BackendTypeSchema.optional(),
      coordinateSpace: CoordinateSpaceArg,
    },
    async ({ target, x, y, backend, coordinateSpace }) => {
      const { exec, protectedActive } = await guardInput("mac_move", target, {
        x,
        y,
        backend,
        coordinateSpace: coordinateSpace ?? "logical",
      });
      const res = await performMove(exec, {
        x,
        y,
        backend,
        coordinateSpace,
        isProtectedContext: protectedActive,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 6. mac_scroll
  server.tool(
    "mac_scroll",
    "Scroll at (x, y) on the macOS screen (negative deltaY scrolls up, positive scrolls down). Escalates to requiring a protected-prompt lease when a protected prompt is active or prompt inspection is unavailable.",
    {
      target: z.string().optional(),
      x: z.number(),
      y: z.number(),
      deltaY: z.number().int().min(-MAX_SCROLL_DELTA).max(MAX_SCROLL_DELTA),
      backend: BackendTypeSchema.optional(),
      coordinateSpace: CoordinateSpaceArg,
    },
    async ({ target, x, y, deltaY, backend, coordinateSpace }) => {
      const { exec, protectedActive } = await guardInput("mac_scroll", target, {
        x,
        y,
        deltaY,
        backend,
        coordinateSpace: coordinateSpace ?? "logical",
      });
      const res = await performScroll(exec, {
        x,
        y,
        deltaY,
        backend,
        coordinateSpace,
        isProtectedContext: protectedActive,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 7. mac_drag
  server.tool(
    "mac_drag",
    "Press the left button at (fromX, fromY), drag to (toX, toY) and release. Use it to select text, move or resize windows, drag files, and move sliders. Raise durationMs if an app misses a fast drag. Escalates to requiring a protected-prompt lease when a protected prompt is active or prompt inspection is unavailable.",
    {
      target: z.string().optional(),
      fromX: z.number(),
      fromY: z.number(),
      toX: z.number(),
      toY: z.number(),
      durationMs: z
        .number()
        .int()
        .min(0)
        .max(MAX_DRAG_MS)
        .optional()
        .describe(`How long the movement takes (default ${DEFAULT_DRAG_MS})`),
      coordinateSpace: CoordinateSpaceArg,
    },
    async ({ target, ...drag }) => {
      const { exec } = await guardInput("mac_drag", target, {
        ...drag,
        coordinateSpace: drag.coordinateSpace ?? "logical",
      });
      const res = await performDrag(exec, drag);
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 8. mac_type
  server.tool(
    "mac_type",
    "Type non-secret text into the focused macOS UI element. Never pass passwords here; use mac_unlock_session or mac_keychain_unlock for owner-brokered credentials. Escalates to requiring a protected-prompt lease when a protected prompt is active or prompt inspection is unavailable.",
    {
      target: z.string().optional(),
      text: z.string().max(4096),
      pressEnter: z.boolean().optional(),
      backend: BackendTypeSchema.optional(),
    },
    async ({ target, text, pressEnter, backend }) => {
      const { exec, protectedActive } = await guardInput("mac_type", target, {
        length: text.length,
        pressEnter: Boolean(pressEnter),
        backend: backend ?? "auto",
      });
      const res = await performTypeText(exec, {
        text,
        pressEnter,
        backend,
        isProtectedContext: protectedActive,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 9. mac_key
  server.tool(
    "mac_key",
    "Send a macOS key or shortcut (e.g., 'return', 'escape', 'tab', 'cmd+space', 'cmd+w'). Escalates to requiring a protected-prompt lease when a protected prompt is active or prompt inspection is unavailable.",
    {
      target: z.string().optional(),
      shortcut: z.string().describe("Key or chord separated by +, e.g. 'return', 'escape', 'cmd+space'"),
      backend: BackendTypeSchema.optional(),
    },
    async ({ target, shortcut, backend }) => {
      const { exec, protectedActive } = await guardInput("mac_key", target, {
        shortcut,
        backend,
      });
      const res = await performKeyShortcut(exec, {
        shortcut,
        backend,
        isProtectedContext: protectedActive,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 10. mac_unlock_session (Zero-Exposure Secret Broker!)
  server.tool(
    "mac_unlock_session",
    "Unlock the macOS Lock Screen, LoginWindow, or an active SecurityAgent password dialog using the owner-brokered password. The password never enters the model context or logs.",
    {
      target: z.string().optional(),
      wakeDisplay: z.boolean().optional(),
      backend: BackendTypeSchema.optional(),
    },
    async ({ target, wakeDisplay, backend }) => {
      const { exec, audit } = guard("unlock-session", "mac_unlock_session", target, {
        wakeDisplay: wakeDisplay ?? true,
        backend: backend ?? "auto",
      });
      const res = await performBrokeredUnlock(exec, { wakeDisplay, backend });
      audit.recordPromptRequester(actor, exec.target.id, res.requestedBy);
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  server.tool(
    "mac_app_login",
    "Type a password the owner saved for one app into that app's focused password field, without the password entering the model context. Refuses unless the app in front has the code signature the owner enrolled. mac_status lists the saved logins. Focus the password field first; type usernames with mac_type.",
    {
      target: z.string().optional(),
      name: z.string().describe("Name of the saved login"),
      submit: z.boolean().optional().describe("Press Return after the password (default true)"),
    },
    async ({ target, name, submit }) => {
      const { exec } = guard("app-login", "mac_app_login", target, { name, submit });
      const res = await performAppLogin(exec, { name, submit });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 11. mac_keychain_unlock
  server.tool(
    "mac_keychain_unlock",
    "Unlock macOS login.keychain-db using the owner-brokered password without exposing it to the agent, and optionally harden settings to stop disconnects and sleep from locking the keychain. Over SSH, macOS applies the unlock only to that one login; for a Keychain prompt on the screen use mac_unlock_session.",
    {
      target: z.string().optional(),
      harden: z
        .boolean()
        .optional()
        .describe("Disable sleep/idle auto-lock on login.keychain-db"),
    },
    async ({ target, harden }) => {
      const { exec } = guard("keychain", "mac_keychain_unlock", target, {
        harden: Boolean(harden),
      });
      const unlocked = await unlockKeychain(exec);
      const hardened = harden ? await hardenHeadlessKeychain(exec) : null;
      const status = await getKeychainStatus(exec);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ unlocked, hardened, status }, null, 2),
          },
        ],
      };
    },
  );

  // 12. mac_filevault_unlock
  server.tool(
    "mac_filevault_unlock",
    "Unlock a FileVault-locked Apple Silicon Mac running macOS 26+ (Tahoe) over native pre-boot SSH, or perform an authenticated reboot (fdesetup authrestart) on macOS 13-27.",
    {
      target: z.string().optional(),
      action: z.enum(["status", "preboot-unlock", "authrestart"]),
      delayMinutes: z.number().int().min(0).max(60).optional(),
    },
    async ({ target, action, delayMinutes }) => {
      if (action === "status") {
        const { exec } = guard("observe", "mac_filevault_status", target);
        const status = await getFileVaultStatus(exec);
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        };
      }

      const { exec } = guard("filevault", `mac_filevault_${action}`, target, {
        action,
        delayMinutes,
      });

      if (action === "preboot-unlock") {
        const res = await unlockPrebootFileVaultOverSsh(exec.target);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      const res = await triggerAuthenticatedReboot(exec, delayMinutes ?? 0);
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 13. mac_recover_services
  server.tool(
    "mac_recover_services",
    "Heal hung macOS remote-control services without rebooting: restarts stuck pboard (clipboard daemon), optionally restarts screensharingd, sets RestoreMachineState=NO to stop disconnect locks, and starts caffeinate.",
    {
      target: z.string().optional(),
      restartPboard: z.boolean().optional(),
      restartScreenSharing: z.boolean().optional(),
      disableRestoreMachineState: z.boolean().optional(),
      keepAwakeSeconds: z.number().int().min(0).max(86400).optional(),
    },
    async ({
      target,
      restartPboard,
      restartScreenSharing,
      disableRestoreMachineState,
      keepAwakeSeconds,
    }) => {
      const { exec } = guard("service-recovery", "mac_recover_services", target, {
        restartPboard,
        restartScreenSharing,
        disableRestoreMachineState,
        keepAwakeSeconds,
      });
      const res = await recoverMacServices(exec, {
        restartPboard,
        restartScreenSharing,
        disableRestoreMachineState,
        keepAwakeSeconds,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 14. mac_virtual_display
  server.tool(
    "mac_virtual_display",
    "Inspect, start, or stop a persistent headless CGVirtualDisplay via t3nokvm-macos (eliminating physical HDMI dummy plugs and display-collapse locks).",
    {
      target: z.string().optional(),
      action: z.enum(["status", "start", "stop"]),
      width: z.number().int().min(800).max(5120).optional(),
      height: z.number().int().min(600).max(2880).optional(),
      hiDpi: z.boolean().optional(),
    },
    async ({ target, action, width, height, hiDpi }) => {
      const cap: Capability = action === "status" ? "observe" : "virtual-display";
      const { exec } = guard(cap, `mac_virtual_display_${action}`, target, {
        action,
        width,
        height,
        hiDpi,
      });
      const res = await manageVirtualDisplay(exec, action, { width, height, hiDpi });
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    },
  );

  // 15. mac_verify_prompts
  server.tool(
    "mac_verify_prompts",
    "Run the empirical macOS verification harness on the target Mac across RFB, DriverKit HID, and CGEvent backends and write a Markdown + JSON evidence report.",
    {
      target: z.string().optional(),
      outputDir: z.string().optional(),
      includeDestructive: z
        .boolean()
        .optional()
        .describe("Include lock-screen suspend + brokered unlock test"),
      scenarioIds: z.array(z.string()).optional(),
    },
    async ({ target, outputDir, includeDestructive, scenarioIds }) => {
      const selectedScenarioIds = resolveVerificationScenarioIds(scenarioIds);
      const requestedOutDir =
        outputDir !== undefined
          ? resolveSafeVerificationOutputDir(outputDir, target ?? "")
          : undefined;
      const verifyMeta = {
        includeDestructive: Boolean(includeDestructive),
        scenarioIds: selectedScenarioIds,
      };
      const { exec } = guard("protected-prompt", "mac_verify_prompts", target, verifyMeta);
      const caps = requiredVerifyCapabilities(
        selectedScenarioIds,
        Boolean(includeDestructive),
        Boolean(exec.target.loginPasswordRef),
      );
      for (const cap of caps.filter((c) => c !== "protected-prompt")) {
        guard(cap, "mac_verify_prompts", target, verifyMeta);
      }
      const outDir =
        requestedOutDir ?? resolveSafeVerificationOutputDir(undefined, exec.target.id);
      // The disconnect scenario needs every connection to really close.
      const oneShotExec = new TargetExecutor(exec.target);
      const { report, jsonPath, markdownPath } = await runMacVerificationSuite(oneShotExec, {
        outputDir: outDir,
        includeDestructive,
        scenarioIds: selectedScenarioIds,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ jsonPath, markdownPath, report }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "mac_test_permissions",
    "Test how a Mac app handles permission prompts. Resets the app's permissions, opens it, presses Don't Allow on every prompt, then repeats with Allow. Returns what macOS recorded for each and whether the app kept running, and saves screenshots with a Markdown + JSON report. The app is quit and its permissions are reset again at the end. Permissions that only System Settings can allow are reported as manual.",
    {
      target: z.string().optional(),
      app: z.string().describe("Full path of the app on the Mac, such as /Applications/Example.app"),
      waitSeconds: z
        .number()
        .int()
        .min(1)
        .max(300)
        .optional()
        .describe(`How long to wait for the next prompt (default ${PERMISSION_TEST_WAIT_SECONDS})`),
      outputDir: z.string().optional(),
    },
    async ({ target, app, waitSeconds, outputDir }) => {
      const requestedOutDir =
        outputDir !== undefined ? resolveSafeVerificationOutputDir(outputDir, target ?? "") : undefined;
      const { exec } = guard("protected-prompt", "mac_test_permissions", target, { app });
      const res = await runPermissionTest(exec, {
        app,
        waitSeconds,
        outputDir: requestedOutDir ?? resolveSafeVerificationOutputDir(undefined, exec.target.id),
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    },
  );

  // 16. mac_clipboard (explicit timeout-isolated push/pull, never auto-synced)
  server.tool(
    "mac_clipboard",
    "Explicitly pull or push Mac clipboard text with a strict 2-second deadline, decoupled from RFB video/input so a hung pboard never stalls control.",
    {
      target: z.string().optional(),
      action: z.enum(["pull", "push"]),
      text: z.string().optional().describe("Text to copy to Mac clipboard when action='push'"),
    },
    async ({ target, action, text }) => {
      const { exec } = guard("clipboard", `mac_clipboard_${action}`, target, {
        action,
        length: text?.length,
      });
      if (action === "pull") {
        const res = await pullMacClipboard(exec);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      }
      const res = await pushMacClipboard(exec, text ?? "");
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    },
  );

  // 17. mac_wake_on_lan
  server.tool(
    "mac_wake_on_lan",
    "Send Wake-on-LAN UDP magic packets to wake a sleeping Mac on the local subnet without external hardware.",
    {
      target: z.string().optional(),
      macAddress: z.string().optional().describe("Override Ethernet MAC address (defaults to target.macAddress)"),
      broadcastAddress: z.string().optional(),
    },
    async ({ target, macAddress, broadcastAddress }) => {
      const { exec } = guard("service-recovery", "mac_wake_on_lan", target, {
        broadcastAddress,
      });
      const mac = macAddress ?? exec.target.macAddress;
      if (!mac) {
        throw new Error(
          `No MAC address provided or configured for target "${exec.target.id}". Run mac_power_status to discover en0 MAC.`,
        );
      }
      const res = await sendWakeOnLan({
        macAddress: mac,
        broadcastAddress: broadcastAddress ?? exec.target.wolBroadcastAddress,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    },
  );

  // 18. mac_power_status
  server.tool(
    "mac_power_status",
    "Inspect or configure native macOS power/freeze recovery (pmset autorestart, Wake-on-LAN womp, systemsetup restartfreeze, Ethernet MAC, and Apple Lights Out Management hardware eligibility).",
    {
      target: z.string().optional(),
      enableAutoRestart: z.boolean().optional(),
      enableWakeOnLan: z.boolean().optional(),
      enableRestartOnFreeze: z.boolean().optional(),
    },
    async ({ target, enableAutoRestart, enableWakeOnLan, enableRestartOnFreeze }) => {
      const mutating = Boolean(enableAutoRestart || enableWakeOnLan || enableRestartOnFreeze);
      const { exec } = guard(
        mutating ? "service-recovery" : "observe",
        "mac_power_status",
        target,
        { enableAutoRestart, enableWakeOnLan, enableRestartOnFreeze },
      );
      const applied = mutating
        ? await configureMacPowerResilience(exec, {
            enableAutoRestart,
            enableWakeOnLan,
            enableRestartOnFreeze,
          })
        : null;
      const capabilities = await inspectMacPowerCapabilities(exec);
      return {
        content: [{ type: "text", text: JSON.stringify({ capabilities, applied }, null, 2) }],
      };
    },
  );

  // 19. mac_power_cycle (optional smart plug adapter with cooldown interlock)
  server.tool(
    "mac_power_cycle",
    "Trigger an optional owner-configured smart plug (Shelly Gen2, Tasmota, Home Assistant, Generic HTTP) to hard power-cycle a frozen AC-powered desktop Mac (Mac mini/Studio/Pro) with a device-side auto-restore timer and 120s cooldown.",
    {
      target: z.string().optional(),
      offSeconds: z.number().int().min(3).max(30).optional(),
    },
    async ({ target, offSeconds }) => {
      const { exec } = guard("power-cycle", "mac_power_cycle", target, { offSeconds });
      if (!exec.target.powerPlug) {
        throw new Error(
          `No powerPlug configured for target "${exec.target.id}". Configure targets.${exec.target.id}.powerPlug in ~/.config/t3nokvm/config.json.`,
        );
      }
      const res = await executePowerCycle(exec.target.id, exec.target.powerPlug, {
        offSeconds,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    },
  );

  return server;
}

/** Unreadable configuration counts as killed. */
function isKilledNow(): boolean {
  try {
    const config = loadConfig();
    return createPolicy(config, config.defaultTarget).isKilled();
  } catch {
    return true;
  }
}

export async function startStdioMcpServer(): Promise<void> {
  const rfbConnections = new RfbPool({ isKilled: isKilledNow });
  const server = createNoKvmMcpServer({ rfbConnections });
  process.stdin.once("end", () => rfbConnections.drain());
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
  await server.connect(new StdioServerTransport());
}
