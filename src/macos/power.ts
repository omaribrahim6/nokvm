import { runAsAdmin } from "./admin.js";
import type { TargetExecutor } from "../transport/target.js";

export interface MacPowerCapabilities {
  hardwareModel: string;
  hasBattery: boolean;
  pmsetCapabilities: string;
  autorestart: boolean | null;
  wakeOnNetworkAccess: boolean | null;
  restartOnFreeze: string;
  primaryEthernetMac: string | null;
  lomSupportedHardware: boolean;
}

export async function inspectMacPowerCapabilities(
  exec: TargetExecutor,
): Promise<MacPowerCapabilities> {
  const script = [
    'echo "MODEL=$(sysctl -n hw.model 2>/dev/null || echo unknown)"',
    'if pmset -g batt 2>/dev/null | grep -qi "InternalBattery"; then echo "HAS_BATTERY=true"; else echo "HAS_BATTERY=false"; fi',
    'echo "PMSET_CAP=$(pmset -g cap 2>/dev/null | tr "\\n" " ")"',
    'echo "PMSET_CUR=$(pmset -g custom 2>/dev/null | grep -E "autorestart|womp" | tr "\\n" ";")"',
    'echo "FREEZE=$(sudo -n systemsetup -getrestartfreeze 2>&1 || echo requires-sudo)"',
    'echo "MAC_EN0=$(ifconfig en0 2>/dev/null | awk \'/ether/{print $2; exit}\')"',
  ].join("; ");

  const res = await exec.execShell(script, { timeoutMs: 10000 });
  const kv = new Map<string, string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) kv.set(line.slice(0, idx), line.slice(idx + 1).trim());
  }

  const model = kv.get("MODEL") ?? "unknown";
  const hasBattery = kv.get("HAS_BATTERY") === "true";
  const cur = kv.get("PMSET_CUR") ?? "";
  const autoMatch = cur.match(/autorestart\s+(\d+)/i);
  const wompMatch = cur.match(/womp\s+(\d+)/i);

  // Apple Lights Out Management (LOM) is supported on desktop Macs (Mac mini, Mac Studio, Mac Pro) via MDM
  const lomSupportedHardware = /Macmini|MacStudio|MacPro|Mac14,[34]|Mac15,|Mac16,1[01]/i.test(model) && !hasBattery;

  return {
    hardwareModel: model,
    hasBattery,
    pmsetCapabilities: kv.get("PMSET_CAP") ?? "",
    autorestart: autoMatch ? autoMatch[1] === "1" : null,
    wakeOnNetworkAccess: wompMatch ? wompMatch[1] === "1" : null,
    restartOnFreeze: kv.get("FREEZE") ?? "unknown",
    primaryEthernetMac: kv.get("MAC_EN0") || null,
    lomSupportedHardware,
  };
}

export async function configureMacPowerResilience(
  exec: TargetExecutor,
  options: {
    enableAutoRestart?: boolean;
    enableWakeOnLan?: boolean;
    enableRestartOnFreeze?: boolean;
  } = {},
): Promise<{ applied: string[]; warnings: string[] }> {
  const applied: string[] = [];
  const warnings: string[] = [];

  if (options.enableAutoRestart) {
    const r = await runAsAdmin(exec, "pmset -a autorestart 1", { timeoutMs: 8000 });
    if (r.exitCode === 0) applied.push("pmset -a autorestart 1");
    else warnings.push(`autorestart failed: ${(r.stdout + " " + r.stderr).trim()}`);
  }
  if (options.enableWakeOnLan) {
    const r = await runAsAdmin(exec, "pmset -a womp 1", { timeoutMs: 8000 });
    if (r.exitCode === 0) applied.push("pmset -a womp 1");
    else warnings.push(`womp failed: ${(r.stdout + " " + r.stderr).trim()}`);
  }
  if (options.enableRestartOnFreeze) {
    const r = await runAsAdmin(exec, "systemsetup -setrestartfreeze on", { timeoutMs: 8000 });
    if (r.exitCode === 0) applied.push("systemsetup -setrestartfreeze on");
    else warnings.push(`setrestartfreeze failed: ${(r.stdout + " " + r.stderr).trim()}`);
  }

  return { applied, warnings };
}
