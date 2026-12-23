import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { T3NoKVMConfigSchema } from "../src/config/schema.js";
import { createNoKvmMcpServer } from "../src/mcp/server.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("T3NoKVM T3 Code MCP Server", () => {
  it("registers every tool and enforces owner-approved policy on elevated actions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3nokvm-mcp-"));
    dirs.push(dir);

    const config = T3NoKVMConfigSchema.parse({
      defaultTarget: "mac",
      policyMode: "owner-approved",
      killSwitchFile: join(dir, "KILL"),
      auditLogFile: join(dir, "audit.jsonl"),
      leasesFile: join(dir, "leases.json"),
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
    });

    const server = createNoKvmMcpServer({ config });
    const client = new Client({ name: "test-t3-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    const toolNames = tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "mac_app_login",
      "mac_click",
      "mac_clipboard",
      "mac_drag",
      "mac_filevault_unlock",
      "mac_inspect_prompts",
      "mac_key",
      "mac_keychain_unlock",
      "mac_move",
      "mac_power_cycle",
      "mac_power_status",
      "mac_recover_services",
      "mac_screenshot",
      "mac_scroll",
      "mac_status",
      "mac_test_permissions",
      "mac_type",
      "mac_unlock_session",
      "mac_verify_prompts",
      "mac_virtual_display",
      "mac_wake_on_lan",
    ]);

    // Calling an elevated tool without an owner lease must be denied cleanly
    const res = await client.callTool({
      name: "mac_unlock_session",
      arguments: { target: "mac" },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    expect(text).toMatch(/Policy denied/i);

    await client.close();
    await server.close();
  });
});
