# Guides

Two ways to use what `t3nokvm` already does. Both start from the [setup guide](T3_CODE_SETUP.md).

## Stop typing your Mac password into prompts

Password-stealing malware on macOS [shows its own password dialog](https://objective-see.org/blog/blog_0x88.html) and waits for you to fill it in. If you never type your password into a dialog, that trick stops working on you.

When a password prompt appears, leave it alone and run this, or ask your agent to:

```bash
t3nokvm unlock --target macbook
```

It types the password only into the Lock Screen or a prompt that belongs to a verified part of macOS. A look-alike gets an error instead of your password. The result names the program that opened the prompt (`requestedBy`), and so does the audit log.

What it does not do:

- **It does not judge the request.** Any program can open a real macOS prompt. If you did not expect one, press Cancel.
- **Keep the saved password off the Mac you protect.** Malware that runs as you can read files and Keychain items that you can read. Run `t3nokvm` on another computer, or set it up with `t3nokvm init --password-op "op://Vault/Item/password"`, so 1Password has to unlock first.
- You still type your password at the login window and after a restart.

## Help a relative with their Mac

Your agent works on their Mac while they watch the pointer move, and you can follow along on your phone.

**Once, on their Mac:**
1. Install Tailscale and add the Mac to your network, so nothing is open to the internet.
2. In System Settings > General > Sharing, turn on **Remote Login** and **Screen Sharing**, both only for their account.

**Once, on your computer:** run `ssh-copy-id` and `t3nokvm init` with their Mac's Tailscale name and their account, as in the setup guide. Keep `owner-approved`, so the agent asks you before it changes anything.

Use the account they are logged in to. With any other account, macOS opens a separate desktop that they cannot see.

**Each time:**

```bash
t3nokvm ui --target mum
tailscale serve --https=443 http://127.0.0.1:4777
```

Open the Tailscale address on your phone to watch, approve what the agent asks for, or stop it with the kill switch.

Before you start, agree on it with them: you store their Mac password, and you can see their screen whenever both settings are on. They can end it at any time by turning off Screen Sharing and Remote Login.
