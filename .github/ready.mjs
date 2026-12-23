// Throwaway: types one letter every 200 ms from the moment of connecting, to see which one arrives first.
const { loadConfig } = await import(`${process.cwd()}/dist/config/store.js`);
const { openRfbConnection } = await import(`${process.cwd()}/dist/transport/target.js`);
const { execFileSync } = await import("node:child_process");
const target = loadConfig().targets.ci; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mac = (cmd) => { try { return execFileSync("ssh", ["-o", "BatchMode=yes", `t3test@${target.host}`, cmd], { encoding: "utf8" }).trim(); } catch (e) { return `(${e.status})`; } };
const letters = "abcdefghijklmnopqrstuvwxy";
async function sample(name, before = async () => {}) {
  const t0 = Date.now(); const { client, close } = await openRfbConnection(target); const connected = Date.now();
  await before(client); const sent = {};
  for (const l of letters) { sent[l] = Date.now() - connected; await client.typeText(l, 5); await sleep(190); }
  await client.pressShortcut("return"); await sleep(200); await client.pressShortcut("cmd+s"); await client.confirmInput(60000); await sleep(1500);
  const line = mac("tail -1 /tmp/t.txt"); const first = line.match(/[a-z]/)?.[0];
  console.log(name, "connect took", connected - t0, "ms; arrived:", line, "; first letter was sent", sent[first], "ms after connecting; agents:", mac("ps -axo etime,user,comm | grep -c '[S]creensharingAgent'"));
  close();
}
for (let i = 0; i < 4; i++) { await sample(`plain ${i}`); await sleep(500); }
for (let i = 0; i < 2; i++) { await sample(`frame first ${i}`, (c) => c.captureRawFrame(60000)); }
for (let i = 0; i < 2; i++) { await sample(`pointer first ${i}`, (c) => c.sendPointerEvent(300, 300, 0)); }
const keep = await openRfbConnection(target); await sleep(4000);
for (let i = 0; i < 3; i++) await sample(`other connection open ${i}`);
keep.close();
await sleep(20000); await sample("after 20 s without a connection");
