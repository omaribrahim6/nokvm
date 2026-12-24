import { resolveSecret } from "../security/secrets.js";
import { shellQuote, type TargetExecutor } from "../transport/target.js";
import type { InputResult } from "./backends.js";
import { inspectFocus } from "./prompts.js";
import { SCREEN_LOCKED_TEST, SECURE_INPUT_PID_COMMAND } from "./session.js";

const OPENS_WEB_LINKS = "OPENS_WEB_LINKS";

/**
 * Reads the code-signing requirement that identifies an app across its updates. Browsers are
 * refused: their signature says nothing about which website a password field belongs to.
 */
export async function readAppRequirement(exec: TargetExecutor, appPath: string): Promise<string> {
  if (!appPath.startsWith("/")) {
    throw new Error(`Pass the full path of the app on the Mac, such as /Applications/Example.app. Got "${appPath}".`);
  }
  const app = shellQuote(appPath);
  const res = await exec.execShell(
    [
      `[ -d ${app} ] || { echo "No app at that path on the Mac." >&2; exit 1; }`,
      `codesign --verify ${app} || exit 1`,
      `if plutil -extract CFBundleURLTypes json -o - ${app}/Contents/Info.plist 2>/dev/null | grep -qi '"https"'; then echo ${OPENS_WEB_LINKS}; exit 0; fi`,
      `codesign -d -r- ${app} 2>/dev/null | sed -n 's/^#* *designated => //p'`,
    ].join("\n"),
    { timeoutMs: 60_000 },
  );
  const requirement = res.stdout.trim();
  if (requirement === OPENS_WEB_LINKS) {
    throw new Error(
      `"${appPath}" opens web links, so t3nokvm cannot tell which website would receive the password. App logins are for apps with their own sign-in window.`,
    );
  }
  if (res.exitCode !== 0 || !requirement || requirement.includes("\n")) {
    throw new Error(
      `Could not read the code signature of "${appPath}": ${res.stderr.trim() || "the app is not signed"}`,
    );
  }
  return requirement;
}

/** Succeeds only while the enrolled app is in front, on an unlocked screen, with a password field focused. */
async function verifyAppPasswordField(
  exec: TargetExecutor,
  name: string,
  requirement: string,
): Promise<void> {
  const res = await exec.execShell(
    [
      `if ${SCREEN_LOCKED_TEST}; then echo "the screen is locked"; exit 1; fi`,
      `pid=$(${SECURE_INPUT_PID_COMMAND})`,
      `[ -n "$pid" ] || { echo "no password field has focus"; exit 1; }`,
      `[ "$(lsappinfo info -only pid "$(lsappinfo front)")" = "\\"pid\\"=$pid" ] || { echo "the password field is not in the app in front"; exit 1; }`,
      `codesign --verify -R=${shellQuote(requirement)} "$pid" 2>/dev/null || { echo "the password field belongs to another app: $(ps -o comm= -p "$pid")"; exit 1; }`,
      `echo "verified $pid"`,
    ].join("\n"),
    { timeoutMs: 15_000 },
  );
  if (res.exitCode !== 0 || !/^verified \d+$/.test(res.stdout.trim())) {
    throw new Error(
      `Refusing to type the "${name}" password: ${res.stdout.trim() || res.stderr.trim() || "the check did not finish"}. Bring the app to the front, click its password field, and try again.`,
    );
  }
}

/** Types an app's saved password into that app. The password never enters agent context or logs. */
export async function performAppLogin(
  exec: TargetExecutor,
  opts: { name: string; submit?: boolean },
): Promise<InputResult> {
  const { appLogins } = exec.target;
  const login = Object.hasOwn(appLogins, opts.name) ? appLogins[opts.name] : undefined;
  if (!login) {
    const known = Object.keys(appLogins).join(", ") || "(none)";
    throw new Error(
      `No app login "${opts.name}" on "${exec.target.id}". Saved logins: ${known}. The owner adds one with \`t3nokvm app-login add\`.`,
    );
  }
  await verifyAppPasswordField(exec, opts.name, login.requirement);
  // macOS reports secure input per app. With Accessibility permission the exact field is known too.
  const focus = await inspectFocus(exec);
  if (focus.available && !focus.isSecureTextField) {
    throw new Error(`Refusing to type the "${opts.name}" password: the focused field is not a password field.`);
  }

  const password = resolveSecret(login.passwordRef, `app login "${opts.name}"`);
  await exec.withRfb(async (client) => {
    await client.waitUntilInputWorks();
    await verifyAppPasswordField(exec, opts.name, login.requirement);
    await client.typeText(password, 25);
    if (opts.submit ?? true) {
      await new Promise((r) => setTimeout(r, 120));
      await client.pressShortcut("return");
    }
  });
  return {
    backendUsed: "rfb",
    action: "app-login",
    details: `Typed the saved "${opts.name}" password${(opts.submit ?? true) ? " + Return" : ""} into the verified app (secret redacted)`,
  };
}
