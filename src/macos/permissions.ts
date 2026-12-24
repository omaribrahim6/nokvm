import { shellQuote, type TargetExecutor } from "../transport/target.js";
import { performClick, readBrightness } from "./backends.js";
import { inspectPromptPositions, type DetectedPrompt } from "./prompts.js";

export type PermissionChoice = "allow" | "deny";

/** One permission request of an app, as macOS logged it. */
export interface PermissionRequest {
  id: string;
  /**
   * The app's bundle identifier, or its path when it has none. Empty for an unanswered Automation
   * prompt, because macOS logs that one without an identifier.
   */
  app: string;
  /** What the app asked for, such as "Microphone". */
  service: string;
  /** Null while macOS waits for an answer. "unlogged" for Automation: macOS logs that it was answered, not how. */
  answer: RecordedAnswer | null;
  /** False when macOS decided by itself, for example because the app quit. */
  answeredByUser: boolean;
  /** Only System Settings can allow this one, such as Screen Recording. */
  settingsOnly?: boolean;
}

export type RecordedAnswer = "allowed" | "denied" | "limited" | "unlogged";

export interface PermissionAnswer {
  app: string;
  service: string;
  choice: PermissionChoice;
  recorded: RecordedAnswer;
}

const LOG_PREDICATE =
  'process == "tccd" AND (eventMessage BEGINSWITH "AUTHREQ_PROMPTING" OR eventMessage BEGINSWITH "AUTHREQ_RESULT" OR eventMessage BEGINSWITH "Prompting for access to indirect object" OR eventMessage BEGINSWITH "Publishing <TCCDEvent")';
const ANSWERS: Record<string, PermissionRequest["answer"]> = { "0": "denied", "2": "allowed", "3": "limited" };
/** The process that shows prompts for permissions only System Settings can allow. */
export const SETTINGS_PROMPT = "universalAccessAuthWarn";
const USER_CONSENT = "2";
const AUTOMATION = "AppleEvents";
const ANSWER_TIMEOUT_MS = 12_000;

/** Reads tccd's log lines (measured on macOS 15.8.3 and 26.7.3, 2026-12-23), oldest request first. */
export function parsePermissionLog(log: string): PermissionRequest[] {
  const requests = new Map<string, PermissionRequest>();
  for (const line of log.split(/\r?\n/)) {
    const asked = /AUTHREQ_PROMPTING: msgID=([\d.]+), service=(?:kTCCService)?(\w+), subject=Sub:\{([^}]*)\}/.exec(line);
    if (asked) {
      const [, id, service, app] = asked;
      requests.set(id!, { id: id!, app: app!, service: service!, answer: null, answeredByUser: false });
      continue;
    }
    if (line.includes("] Prompting for access to indirect object ")) {
      const id = `automation-${requests.size}`;
      requests.set(id, { id, app: "", service: AUTOMATION, answer: null, answeredByUser: false });
      continue;
    }
    const saved = /<TCCDEvent: type=(?:Create|Modify), service=(?:kTCCService)?(\w+), .*\bidentifier=([^>]*)>/.exec(line);
    if (saved) {
      const [, service, app] = saved;
      const all = [...requests.values()];
      const automation = all.find((r) => r.service === AUTOMATION && r.answer === null);
      if (service === AUTOMATION && automation) {
        Object.assign(automation, { app, answer: "unlogged", answeredByUser: true });
      } else if (!all.some((r) => r.service === service && r.app === app)) {
        const id = `settings-${requests.size}`;
        requests.set(id, { id, app: app!, service: service!, answer: "denied", answeredByUser: false, settingsOnly: true });
      }
      continue;
    }
    const answered = /AUTHREQ_RESULT: msgID=([\d.]+), authValue=(\d+), authReason=(\d+)/.exec(line);
    const request = answered && requests.get(answered[1]!);
    if (request) {
      request.answer = ANSWERS[answered[2]!] ?? null;
      request.answeredByUser = answered[3] === USER_CONSENT;
    }
  }
  return [...requests.values()];
}

/** The Mac's own clock, in the format `log show --start` takes. */
export async function macTime(exec: TargetExecutor, minutesAgo = 0): Promise<string> {
  const res = await exec.execShell(`date -v-${minutesAgo}M '+%Y-%m-%d %H:%M:%S'`, { timeoutMs: 8000 });
  return res.stdout.trim();
}

export async function readPermissionRequests(exec: TargetExecutor, since: string): Promise<PermissionRequest[]> {
  const res = await exec.execShell(
    `/usr/bin/log show --start ${shellQuote(since)} --style compact --predicate ${shellQuote(LOG_PREDICATE)}`,
    { timeoutMs: 60_000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `Could not read what macOS recorded: ${res.stderr.trim() || `exit ${res.exitCode}`}. Reading the log needs an administrator account.`,
    );
  }
  return parsePermissionLog(res.stdout);
}

/**
 * Finds the button to press. "Don't Allow" is left of "Allow", or below it when the buttons are
 * stacked. Titles are not compared, because they are in the Mac's language. Without Accessibility
 * permission the positions come from the window's size.
 */
export function findPermissionButton(
  { bounds, buttons }: DetectedPrompt,
  choice: PermissionChoice,
  stacked: boolean,
): { x: number; y: number } {
  const answers = buttons.filter((b) => b.width > 40).sort((a, b) => (Math.abs(a.y - b.y) > 10 ? b.y - a.y : a.x - b.x));
  const button = answers.length >= 2 ? answers[choice === "allow" ? 1 : 0] : undefined;
  if (button) return { x: button.x, y: button.y };
  return {
    x: Math.round(bounds.x + bounds.width * (choice === "allow" ? 0.73 : 0.27)),
    y: Math.round(bounds.y + bounds.height - (stacked && choice === "allow" ? 65 : 30)),
  };
}

/**
 * Whether "Allow" is above "Don't Allow", as for Photos and Calendar. Buttons next to each other
 * leave a gap in the middle of the window. On macOS 15.8.3 and 26.7.3 (2026-12-23) the gap differed
 * from the buttons by 16 or more, and a stacked button from itself by 3 at most.
 */
async function areButtonsStacked(exec: TargetExecutor, { bounds }: DetectedPrompt): Promise<boolean> {
  const y = bounds.y + bounds.height - 22;
  const middle = bounds.x + bounds.width / 2;
  const [left, center, right] = await readBrightness(exec, [middle - 12, middle, middle + 12].map((x) => ({ x, y })));
  return Math.min(Math.abs(center! - left!), Math.abs(center! - right!)) < 8;
}

/** Finds the open permission prompt, once its opening animation is over and its size is final. */
export async function findPermissionPrompt(exec: TargetExecutor): Promise<DetectedPrompt | undefined> {
  let previous = "";
  while (true) {
    const inspection = await inspectPromptPositions(exec);
    if (!inspection.available) throw new Error(`Could not look for prompts: ${inspection.error ?? "unknown reason"}`);
    const prompt = inspection.prompts.find(
      (p) => p.ownerName === "UserNotificationCenter" || p.ownerName === SETTINGS_PROMPT,
    );
    const bounds = JSON.stringify(prompt?.bounds);
    if (!prompt || bounds === previous) return prompt;
    previous = bounds;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/**
 * Screen Recording and Accessibility prompts only offer "Open System Settings" and "Deny". Presses
 * "Deny", the button on the right.
 */
export async function closeSettingsPrompt(exec: TargetExecutor, { bounds }: DetectedPrompt): Promise<void> {
  await performClick(exec, {
    x: Math.round(bounds.x + bounds.width * 0.9),
    y: Math.round(bounds.y + bounds.height - 30),
    isProtectedContext: true,
  });
}

/** Presses Allow or Don't Allow on the open permission prompt, then reports what macOS recorded. */
export async function answerPermissionPrompt(
  exec: TargetExecutor,
  opts: { choice: PermissionChoice; app?: string; since?: string },
): Promise<PermissionAnswer> {
  const prompt = await findPermissionPrompt(exec);
  if (!prompt) throw new Error("No permission prompt is open.");
  if (prompt.ownerName === SETTINGS_PROMPT) {
    throw new Error("This permission can only be allowed in System Settings.");
  }
  const since = opts.since ?? (await macTime(exec, 10));
  const waiting = (await readPermissionRequests(exec, since)).filter((r) => r.answer === null);
  if (waiting.length === 0) {
    throw new Error("A prompt is open, but macOS logged no app asking for a permission in the last 10 minutes. Take a screenshot to see what it is.");
  }
  const other = opts.app && waiting.find((r) => r.app && r.app !== opts.app);
  if (other) {
    throw new Error(`${other.app} is waiting for a permission too, so the open prompt may not be for ${opts.app}. Answer it first.`);
  }

  const stacked = opts.choice === "allow" && (await areButtonsStacked(exec, prompt));
  const button = findPermissionButton(prompt, opts.choice, stacked);
  await performClick(exec, { ...button, isProtectedContext: true });
  const deadline = Date.now() + ANSWER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // Several requests can wait at once, and macOS does not log which one the open prompt is for.
    const answered = (await readPermissionRequests(exec, since)).find(
      (r) => r.answeredByUser && waiting.some((w) => w.id === r.id),
    );
    if (answered?.answer) {
      if (opts.app && answered.app !== opts.app) {
        throw new Error(`The prompt belonged to ${answered.app}, not ${opts.app}. It was answered with ${opts.choice}.`);
      }
      return { app: answered.app, service: answered.service, choice: opts.choice, recorded: answered.answer };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `Clicked, but macOS recorded no answer from ${waiting.map((r) => `${r.app} (${r.service})`).join(", ")}. Take a screenshot to see what is on screen.`,
  );
}
