import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveConfig } from "../src/config/store.js";
import { T3NoKVMConfigSchema } from "../src/config/schema.js";
import { isLoopbackHost, startWebUiServer } from "../src/ui/server.js";

const dirs: string[] = [];
const prevConfigDir = process.env["T3NOKVM_CONFIG_DIR"];

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env["T3NOKVM_CONFIG_DIR"];
  else process.env["T3NOKVM_CONFIG_DIR"] = prevConfigDir;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("t3nokvm Web KVM & Owner Approval Console", () => {
  it("blocks unauthenticated requests (401) and allows owner-authenticated lease/kill operations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3nokvm-ui-"));
    dirs.push(dir);
    process.env["T3NOKVM_CONFIG_DIR"] = dir;

    saveConfig(
      T3NoKVMConfigSchema.parse({
        defaultTarget: "mac",
        policyMode: "owner-approved",
        targets: {
          mac: {
            id: "mac",
            mode: "ssh",
            host: "127.0.0.1",
            rfbHost: "127.0.0.1",
            rfbPort: 5900,
            rfbTunnelOverSsh: false,
          },
        },
      }),
    );

    const ui = await startWebUiServer({ targetId: "mac", host: "127.0.0.1", port: 0 });
    try {
      // Unauthenticated access MUST be rejected with 401
      const unauthHtml = await fetch(ui.url + "/");
      expect(unauthHtml.status).toBe(401);

      const unauthGrant = await fetch(ui.url + "/api/grant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ minutes: 10 }),
      });
      expect(unauthGrant.status).toBe(401);

      // Authenticated Bearer requests succeed
      const authHeaders = {
        Authorization: `Bearer ${ui.ownerToken}`,
        "Content-Type": "application/json",
      };

      const htmlRes = await fetch(ui.url + "/", { headers: authHeaders });
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("KILL SWITCH");
      expect(html).toContain("Brokered Unlock");
      expect(html).toContain("Grant Prompts 15m");
      expect(html).toContain('name="cap"');
      expect(html).toContain("/api/stream");

      // Default /api/grant scopes to ["protected-prompt"] only (not all 10 capabilities)
      const grantRes = await fetch(ui.url + "/api/grant", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ minutes: 10 }),
      });
      expect(grantRes.status).toBe(200);
      const grantData = (await grantRes.json()) as {
        ok: boolean;
        lease: { id: string; capabilities: string[]; grantedAt: string; expiresAt: string };
      };
      expect(grantData.ok).toBe(true);
      expect(grantData.lease.id).toMatch(/^lease_/);
      expect(grantData.lease.capabilities).toEqual(["protected-prompt"]);

      // /api/grant rejects wildcard "all" and unrecognized capabilities with HTTP 400
      const wildcardStringRes = await fetch(ui.url + "/api/grant", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ capabilities: "all", minutes: 15 }),
      });
      expect(wildcardStringRes.status).toBe(400);

      const wildcardArrRes = await fetch(ui.url + "/api/grant", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ capabilities: ["all"], minutes: 15 }),
      });
      expect(wildcardArrRes.status).toBe(400);

      const badCapRes = await fetch(ui.url + "/api/grant", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ capabilities: ["not-a-real-cap"], minutes: 15 }),
      });
      expect(badCapRes.status).toBe(400);

      // /api/grant caps max TTL at 60 minutes (3600s) and honors explicit scoped capabilities
      const cappedRes = await fetch(ui.url + "/api/grant", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          capabilities: ["protected-prompt", "unlock-session"],
          minutes: 240,
        }),
      });
      expect(cappedRes.status).toBe(200);
      const cappedData = (await cappedRes.json()) as {
        lease: { capabilities: string[]; grantedAt: string; expiresAt: string };
      };
      expect(cappedData.lease.capabilities).toEqual(["protected-prompt", "unlock-session"]);
      const ttlSeconds = Math.round(
        (Date.parse(cappedData.lease.expiresAt) - Date.parse(cappedData.lease.grantedAt)) / 1000,
      );
      expect(ttlSeconds).toBe(3600);

      // Kill switch terminates active control and blocks mutating routes (423)
      const killRes = await fetch(ui.url + "/api/kill", { method: "POST", headers: authHeaders });
      expect(killRes.status).toBe(200);

      const blockedClick = await fetch(ui.url + "/api/input", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ events: [{ type: "pointer", x: 10, y: 10, mask: 1 }] }),
      });
      expect(blockedClick.status).toBe(423);

      const unkillRes = await fetch(ui.url + "/api/unkill", { method: "POST", headers: authHeaders });
      expect(unkillRes.status).toBe(200);
    } finally {
      await ui.close();
    }
  });

  it("enforces loopback-only HTTP binding by default and rejects 0.0.0.0 without explicit opt-in", async () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.50")).toBe(false);

    await expect(
      startWebUiServer({ targetId: "mac", host: "0.0.0.0", port: 0 }),
    ).rejects.toThrow(/non-loopback/i);

    await expect(
      startWebUiServer({ targetId: "mac", host: "192.168.1.50", port: 0 }),
    ).rejects.toThrow(/non-loopback/i);
  });
});
