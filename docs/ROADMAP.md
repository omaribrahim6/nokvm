# Roadmap

Entries are dated and appended, so a later reader knows when each was true.

## 2026-12-23: Beyond remote control

A hardware KVM sees pixels. t3nokvm also knows which process is asking, checks its code signature, and can type a password the agent never sees. That combination allows more than clicking prompts from far away.

**Decision: autonomy is the owner's choice, and features stay optional.** An owner who wants a hands-off agent picks `full-access` once and is never asked again. Some protections apply in every mode because they cost the owner nothing: the agent never sees a password, a password is never typed into a window that fails its identity check, the kill switch works, and actions are logged.

| # | Idea | Why it is interesting | What it needs |
| --- | --- | --- | --- |
| 1 | **Full access per Mac** | A spare Mac mini can be wide open while a laptop still asks. | `policyMode` per target, one question in `init`, a `policy` command. |
| 2 | **Permission-flow testing** | "The user clicked Don't Allow" is hard to automate on a Mac with SIP on. t3nokvm can press the real buttons. | A command that resets an app's permissions, runs the Allow and Don't Allow paths, and reports what macOS recorded. |
| 3 | **Native app logins** | A password manager for Mac apps that matches on code signature the way browser ones match on URL. | One secret per app, bound to the app's signature, typed only into that app's focused password field. |
| 4 | **macOS prompt changelog** | Apple changes prompts between releases without documenting it. | Run idea 2 on each macOS version and compare the reports. |
| 5 | **Never type your Mac password again** | Password-stealing malware on macOS shows fake password dialogs. An owner who lets the broker do all the typing has no habit left to exploit. | Mostly packaging: the broker already refuses look-alike dialogs. |
| 6 | **Family tech support** | An agent fixes a relative's Mac while they watch. | Mostly packaging: a setup guide over Tailscale and the web console on a phone. |

**Status on 2026-12-23:** all six are built and waiting for review. Ideas 2, 3 and 4 ran on GitHub's Macs with macOS 15.8.3 and 26.7.3, not yet on a personal Mac. Permission prompts that only System Settings can allow, such as Screen Recording, are reported but not switched on. Location and Notifications prompts are not covered.

**Known gap:** the identity check proves that a macOS prompt is genuine, not that the program behind it deserves the password. Any process can raise a real administrator prompt. With `unlock-session` or `full-access`, an agent therefore has administrator rights on that Mac. Since 2026-12-23 the result and the audit log name the program that opened the prompt, without blocking it.

## 2026-12-23: A separate desktop for the agent

Found while testing on GitHub's Macs: signing in to Screen Sharing as a second user opens a separate desktop, which t3nokvm can see and control while the owner keeps using their own. An agent could work on the same Mac without taking over the screen. One limit measured on macOS 15.8.3 and 26.7.3: macOS closes Allow and Don't Allow prompts at once on such a desktop. Typing works there on macOS 15. On macOS 26 it was only tried before t3nokvm waited for input to start working, so it needs another try.
