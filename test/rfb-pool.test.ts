import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TargetConfigSchema } from "../src/config/schema.js";
import { RfbPool, type RfbPoolOptions } from "../src/transport/rfb-pool.js";
import { TargetExecutor } from "../src/transport/target.js";
import { makePatternRgba, rfbUpdateMsg, startScriptedRfbServer } from "./helpers/scripted-rfb-server.js";

const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  const macos15 = vi.spyOn(TargetExecutor.prototype, "execShell").mockResolvedValue({ stdout: "15.7.4\n", stderr: "", exitCode: 0 });
  cleanups.push(() => macos15.mockRestore());
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(options: Partial<RfbPoolOptions> = {}) {
  const pixels = makePatternRgba(8, 8);
  const server = await startScriptedRfbServer(
    8,
    8,
    rfbUpdateMsg([{ kind: "raw", x: 0, y: 0, w: 8, h: 8, pixels }]),
  );
  cleanups.push(server.close);
  const pool = new RfbPool({ isKilled: () => false, killPollMs: 10, ...options });
  cleanups.push(() => pool.closeAll());
  const executor = (overrides: Record<string, unknown> = {}) =>
    new TargetExecutor(
      TargetConfigSchema.parse({
        id: "mock",
        mode: "local",
        host: "127.0.0.1",
        rfbHost: "127.0.0.1",
        rfbPort: server.port,
        rfbAllowInsecureAuth: true,
        ...overrides,
      }),
      pool,
    );
  return { server, pool, executor };
}

describe("RfbPool", () => {
  it("runs separate actions on one connection and confirms each one's input", async () => {
    const { server, executor } = await setup();
    for (let x = 1; x <= 3; x++) {
      await executor().withRfb((client) => client.move(x, 0));
      expect(server.inputs).toHaveLength(x);
    }
    expect(server.connectionCount()).toBe(1);
  });

  it("never interleaves concurrent actions", async () => {
    const { server, executor } = await setup();
    await Promise.all(["ab", "cd"].map((text) => executor().withRfb((c) => c.typeText(text))));
    const typed = server.inputs.flatMap((i) => ("keysym" in i && i.down ? [String.fromCharCode(i.keysym)] : []));
    expect(typed.join("")).toBe("abcd");
    expect(server.connectionCount()).toBe(1);
  });

  it("reconnects before acting when the connection dropped or went silent while idle", async () => {
    const { server, executor } = await setup({ probeTimeoutMs: 50 });
    await executor().withRfb((client) => client.move(1, 0));
    server.dropConnections();
    await executor().withRfb((client) => client.move(2, 0));
    server.goSilent();
    await executor().withRfb((client) => client.move(3, 0));
    expect(server.connectionCount()).toBe(3);
    expect(server.inputs).toEqual([1, 2, 3].map((x) => ({ x, y: 0, mask: 0 })));
  });

  it("keeps serving after an action fails, on a fresh connection", async () => {
    const { server, executor } = await setup();
    await expect(
      executor().withRfb(async () => {
        throw new Error("action failed");
      }),
    ).rejects.toThrow("action failed");
    await executor().withRfb((client) => client.move(1, 0));
    expect(server.connectionCount()).toBe(2);
  });

  it("reconnects when the target's configuration changes", async () => {
    const { server, executor } = await setup();
    await executor().withRfb((client) => client.move(1, 0));
    await executor({ rfbUsername: "someone-else" }).withRfb((client) => client.move(2, 0));
    expect(server.connectionCount()).toBe(2);
    await vi.waitFor(() => expect(server.openConnections()).toBe(1));
  });

  it("disconnects after the idle period", async () => {
    const { server, executor } = await setup({ idleMs: 40 });
    await executor().withRfb((client) => client.move(1, 0));
    expect(server.openConnections()).toBe(1);
    await vi.waitFor(() => expect(server.openConnections()).toBe(0));
  });

  it("cuts off a running action when the kill switch engages, and refuses new ones", async () => {
    let killed = false;
    const { server, executor } = await setup({ isKilled: () => killed });
    const typing = executor().withRfb((client) => client.typeText("a".repeat(2000)));
    const outcome = expect(typing).rejects.toThrow();
    await vi.waitFor(() => expect(server.inputs.length).toBeGreaterThan(4));
    killed = true;
    await outcome;
    expect(server.inputs.length).toBeLessThan(4000);
    await expect(executor().withRfb((client) => client.move(1, 0))).rejects.toThrow(/kill switch/i);
    expect(server.connectionCount()).toBe(1);
  });

  it("finishes queued actions before closing when drained", async () => {
    const { server, pool, executor } = await setup();
    const actions = [1, 2].map((x) => executor().withRfb((client) => client.move(x, 0)));
    pool.drain();
    await Promise.all(actions);
    expect(server.inputs).toHaveLength(2);
    await vi.waitFor(() => expect(server.openConnections()).toBe(0));
  });
});
