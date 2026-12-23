/**
 * Shell commands that read the login session of the user t3nokvm signs in as. Several users can be
 * logged in to one Mac, each with their own desktop, lock state and focused password field. At the
 * login window, where this user has no session yet, they read the session on the Mac's screen.
 */
const READ_SESSION = [
  `sessions=$(ioreg -n Root -d1 -w0 | sed -n 's/.*"IOConsoleUsers" = //p' | tr '{' '\\n')`,
  `session=$(printf '%s\\n' "$sessions" | grep "\\"kCGSSessionUserIDKey\\"=$(id -u)[,}]" || printf '%s\\n' "$sessions" | grep '"kCGSSessionOnConsoleKey"=Yes')`,
].join("; ");

/** Prints the process whose password field has focus. Needs no Accessibility permission. */
export const SECURE_INPUT_PID_COMMAND = `${READ_SESSION}; printf '%s\\n' "$session" | sed -n 's/.*"kCGSSessionSecureInputPID"=\\([0-9]*\\).*/\\1/p' | head -n 1`;

/** Succeeds while the Lock Screen is showing. */
export const SCREEN_LOCKED_TEST = `{ ${READ_SESSION}; printf '%s\\n' "$session" | grep -q '"CGSSessionScreenIsLocked"=Yes'; }`;
