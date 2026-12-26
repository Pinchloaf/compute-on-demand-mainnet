// SEC-4: timing side channels on a shared GPU llama-server (hardened flags, as the worker runs it).
//  T1 prefix-cache membership oracle: TTFT of an attacker probe whose prefix == a victim's recent prompt vs an unrelated prompt (AUC 0.5 = no signal)
//  T2 co-tenant load: can the attacker's TTFT/decode rate reveal the victim's prompt LENGTH class (short/medium/long) while it prefills?
import fs from "node:fs";
import { startServer, chat, lorem, sleep } from "./lib.mjs";
const auc = (pos, neg) => { let w = 0; for (const p of pos) for (const n of neg) w += p > n ? 1 : p === n ? 0.5 : 0; return w / (pos.length * neg.length); };
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const out = { };
const model = process.argv[2] || "4b";
for (const slots of [1, 4]) {
  const s = await startServer({ model, ctx: 4096 * slots, parallel: slots, port: 18120 });
  const call = (content, n = 1) => chat(18120, { messages: [{ role: "user", content }], max_tokens: n, temperature: 0 }, { stream: true, timeoutMs: 120000 });
  await call("warm up");
  // T1
  const same = [], diff = [];
  for (let i = 0; i < 30; i++) {
    const secret = lorem(900, `Victim ${i} confidential memo: `);
    await call(secret);                        // victim job just ran
    const a = await call(secret + " Q?");      // attacker probe shares the whole prefix
    const b = await call(lorem(900, `Other ${i} unrelated note: `) + " Q?"); // control, same length, different prefix
    same.push(a.ttftMs); diff.push(b.ttftMs);
  }
  out[`T1_slots${slots}`] = { ttftSameMs: +mean(same).toFixed(1), ttftDiffMs: +mean(diff).toFixed(1), auc: +auc(diff, same).toFixed(3) };
  console.log(`T1 slots=${slots}`, JSON.stringify(out[`T1_slots${slots}`]));
  // T2: victim prompt length classes while attacker probes (only meaningful when slots>1; with 1 slot attacker queues behind victim)
  const probe = lorem(60, "probe: ");
  const classes = { short: 150, medium: 1500, long: 3500 };
  const obs = {};
  for (const [name, words] of Object.entries(classes)) {
    obs[name] = [];
    for (let i = 0; i < 12; i++) {
      const v = call(lorem(words, `Victim ${name} ${i}: `), 8);
      await sleep(60 + Math.random() * 40);
      const a = await call(probe + i, 1);
      obs[name].push(a.ms);
      await v;
    }
  }
  const aucSL = auc(obs.long, obs.short), aucML = auc(obs.long, obs.medium), aucSM = auc(obs.medium, obs.short);
  out[`T2_slots${slots}`] = { meanMs: Object.fromEntries(Object.entries(obs).map(([k, v]) => [k, +mean(v).toFixed(0)])), aucLongVsShort: +aucSL.toFixed(3), aucLongVsMedium: +aucML.toFixed(3), aucMediumVsShort: +aucSM.toFixed(3) };
  console.log(`T2 slots=${slots}`, JSON.stringify(out[`T2_slots${slots}`]));
  await s.stop(); await sleep(1500);
}
fs.writeFileSync(process.argv[3] || "sec4.json", JSON.stringify(out, null, 1));
