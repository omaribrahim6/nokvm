// Throwaway: sends input in several ways after connecting. Usage: variants.mjs <keys|click>
const { loadConfig } = await import(`${process.cwd()}/dist/config/store.js`);
const { openRfbConnection } = await import(`${process.cwd()}/dist/transport/target.js`);
const target = loadConfig().targets.ci; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const variants = { a: async () => {}, b: (c) => c.captureRawFrame(60000), c: () => sleep(3000), d: async (c) => { await c.captureRawFrame(60000); await sleep(3000); }, e: () => sleep(10000) };
for (const [letter, prepare] of Object.entries(variants)) {
  const t0 = Date.now(); const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  try {
    const { client, close } = await openRfbConnection(target); const connected = at();
    await prepare(client); const ready = at();
    if (process.argv[2] === "keys") await client.typeText(letter.repeat(8), 20);
    else await client.click(452, 295);
    await client.confirmInput(60000);
    console.log(new Date().toISOString(), letter, "connected", connected, "prepared", ready, "confirmed", at());
    await sleep(1500); close();
  } catch (e) { console.log(letter, "failed", at(), e.message); }
  if (process.argv[2] === "click") { const fs = await import("node:fs"); console.log("  app saw:", fs.existsSync("/tmp/perm.log") ? fs.readFileSync("/tmp/perm.log", "utf8").trim() : "nothing"); }
}
