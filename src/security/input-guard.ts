import type { PolicyMode } from "../config/schema.js";
import {
  detectProtectedPrompts,
  inspectFocus as defaultInspectFocus,
  type FocusInspectionResult,
  type PromptInspectionResult,
} from "../macos/prompts.js";
import type { TargetExecutor } from "../transport/target.js";
import type { AuditLogger } from "./audit.js";
import type { Capability, PolicyEngine } from "./policy.js";

export interface InputGuardContext {
  actor: string;
  exec: TargetExecutor;
  policy: PolicyEngine;
  policyMode: PolicyMode;
  audit: AuditLogger;
  inspectPrompts?: (exec: TargetExecutor) => Promise<PromptInspectionResult>;
  inspectFocus?: (exec: TargetExecutor) => Promise<FocusInspectionResult>;
}

/**
 * Server-side guard shared by every input surface (MCP tools and CLI commands).
 * Prompt inspection fails closed; a verified protected focus (secure text field or
 * Apple auth process) also escalates. Escalation requires a "protected-prompt" lease.
 */
export async function enforceInputGuard(
  ctx: InputGuardContext,
  action: string,
  metadata?: Record<string, unknown>,
): Promise<{ protectedActive: boolean }> {
  const { actor, exec, policy, audit } = ctx;
  const targetId = exec.target.id;

  if (policy.isKilled() || ctx.policyMode === "observe") {
    const early = policy.evaluate("input", targetId);
    audit.record({
      actor,
      target: targetId,
      action,
      capability: "input",
      decision: "deny",
      reason: early.reason,
      metadata,
    });
    throw new Error(`Policy denied "${action}": ${early.reason}`);
  }

  const [promptCheck, focusCheck] = await Promise.all([
    detectProtectedPrompts(exec, ctx.inspectPrompts),
    (ctx.inspectFocus ?? defaultInspectFocus)(exec).then(
      (result) => ({ result, error: undefined }),
      (err: unknown) => ({ result: null, error: err instanceof Error ? err.message : String(err) }),
    ),
  ]);
  const focus = promptCheck.protectedActive ? null : focusCheck.result;
  const focusProtected =
    focus !== null && focus.available && (focus.isSecureTextField || focus.ownedByProtectedAuth);

  const protectedActive = promptCheck.protectedActive || focusProtected;
  const capability: Capability = protectedActive ? "protected-prompt" : "input";
  const focusReason = focusProtected
    ? `Protected focus detected (isSecureTextField=${Boolean(focus?.isSecureTextField)}, ownedByProtectedAuth=${Boolean(focus?.ownedByProtectedAuth)}, verifiedCodeSignature=${String(focus?.verifiedCodeSignature ?? "unknown")}).`
    : focus
      ? `Focus inspection did not require protected context (available=${focus.available}).`
      : promptCheck.protectedActive
        ? "Focus inspection skipped because a protected prompt is already active."
        : `Focus inspection failed (${focusCheck.error ?? "unavailable"}).`;
  const context = `${promptCheck.reason} ${focusReason}`;
  const fullMetadata = {
    ...metadata,
    protectedContext: protectedActive,
    promptInspectionAvailable: promptCheck.available,
    promptFailClosed: promptCheck.failClosed,
    focusProtected,
    focusInspectionAvailable: focus?.available ?? false,
  };

  const decision = policy.evaluate(capability, targetId);
  audit.record({
    actor,
    target: targetId,
    action,
    capability,
    decision: decision.allowed ? "allow" : "deny",
    reason: `${decision.reason} [${context}]`,
    metadata: fullMetadata,
  });
  if (!decision.allowed) {
    throw new Error(`Policy denied "${action}": ${decision.reason} [${context}]`);
  }
  return { protectedActive };
}
