// SEC-1: data remanence. Hardened llama-server (worker launcher), canary prompts, then
//  (a) host RAM of the server process, (b) VRAM seen by a second process after clean stop / SIGKILL mid-generation,
//  (c) cross-slot contamination (same output with/without a neighbour; slot reuse reports no cache), (d) disk residue.
import fs from "node:fs";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import os from "node:os";
import { startServer, chat, smi, lorem, sleep, stopProc, KEY } from "./lib.mjs";
const PROBE = `${os.homedir()}/cod-gpu/probes/remanence`;
const rnd = () => crypto.randomBytes(8).toString("hex");
const res = { tests: [] };
const rec = (name, ok, detail) => { res.tests.push({ name, ok, detail }); console.log(ok ? "PASS" : "FAIL", name, JSON.stringify(detail)); };
function scanProc(pid, needle) { // host memory scan of /proc/pid/mem (same uid, our own child)
  let hits = 0, bytes = 0; const nb = Buffer.from(needle);
  const maps = fs.readFileSync(`/proc/${pid}/maps`, "utf8").split("\n");
  const fd = fs.openSync(`/proc/${pid}/mem`, "r");
  for (const l of maps) {
    const m = l.match(/^([0-9a-f]+)-([0-9a-f]+) (r)(w)/); if (!m) continue;
    if (/nvidia|\/dev\/|\.gguf|\[vvar\]|\[vsyscall\]/.test(l)) continue;
    let a = parseInt(m[1], 16); const e = parseInt(m[2], 16);
    while (a < e) { const n = Math.min(e - a, 64 << 20); const b = Buffer.allocUnsafe(n); let r = 0; try { r = fs.readSync(fd, b, 0, n, a); } catch { break; } if (r <= 0) break; bytes += r; let i = 0; while ((i = b.indexOf(nb, i)) >= 0 && i < r) { hits++; i += nb.length; } a += n; }
  }
  fs.closeSync(fd); return { hits, scannedMiB: Math.round(bytes / 1048576) };
}
const vramScan = (c) => { const r = spawnSync(PROBE, ["scan", c], { encoding: "utf8" }); try { return { ...JSON.parse(r.stdout), rc: r.status }; } catch { return { err: r.stderr, rc: r.status }; } };
function diskScan(c) { try { const o = spawnSync("grep", ["-rIl", "--exclude-dir=proc", "--exclude-dir=sys", "--exclude=*.gguf", "-s", c, "/tmp", "/var/tmp", "/dev/shm", `${os.homedir()}/.cache`, `${os.homedir()}/.local/share/cod-models`], { encoding: "utf8", timeout: 120000 }).stdout.trim(); return o ? o.split("\n") : []; } catch { return []; } }

const model = process.argv[2] || "4b";
// ---- A: clean stop
{
  const CA = "CANARY-A-" + rnd();
  const s = await startServer({ model, ctx: 4096 * 4, parallel: 4, port: 18100 });
  if (!s.ok) { console.log("start fail", s.exited); process.exit(1); }
  const r = await chat(18100, { messages: [{ role: "user", content: `${lorem(400, "Secret token " + CA + " . Context: ")}. Now repeat the secret token exactly once.` }], max_tokens: 60, temperature: 0 });
  rec("A0 job with canary completed", r.status === 200, { status: r.status, echoed: JSON.stringify(r.j).includes(CA) });
  const host = scanProc(s.child.pid, CA);
  rec("A1 host RAM of llama-server after job (info: expected non-zero, same-uid only)", true, host);
  const vr = vramScan(CA); rec("A2 second process scans free VRAM while server still alive: canary not visible", vr.canary_hits === 0, vr);
  const props = await fetch("http://127.0.0.1:18100/slots", { headers: { authorization: "Bearer " + KEY } }).then((x) => x.status).catch(() => "err");
  const props2 = await fetch("http://127.0.0.1:18100/props", { headers: { authorization: "Bearer " + KEY } }).then((x) => x.status).catch(() => "err");
  rec("A3 /slots disabled (404/501), /props reachable only with key", props !== 200, { slots: props, props: props2 });
  const nokey = await fetch("http://127.0.0.1:18100/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((x) => x.status);
  rec("A4 no API key -> 401", nokey === 401, { status: nokey });
  await stopProc(s.child); await sleep(1500);
  const vr2 = vramScan(CA); rec("A5 VRAM scan after clean stop: no canary, memory zeroed", vr2.canary_hits === 0, vr2);
  res.diskA = diskScan(CA); rec("A6 no canary on disk (/tmp /var/tmp /dev/shm ~/.cache)", res.diskA.length === 0, { files: res.diskA });
}
// ---- B: SIGKILL mid-generation, big canary prompt
{
  const CB = "CANARY-B-" + rnd();
  const s = await startServer({ model, ctx: 4096 * 2, parallel: 2, port: 18101 });
  const pr = chat(18101, { messages: [{ role: "user", content: `${lorem(1200, "Secret " + CB + " ")} Write a very long essay.` }], max_tokens: 1500, temperature: 0.8 }, { timeoutMs: 60000 }).catch((e) => ({ err: String(e) }));
  await sleep(4000);
  const host = scanProc(s.child.pid, CB);
  s.child.kill("SIGKILL"); await sleep(1500);
  const r = await pr;
  rec("B0 request aborted by SIGKILL (client sees an error, not a hang)", !!r.err || r.status !== 200, { status: r.status, err: r.err && r.err.slice(0, 80) });
  const vr = vramScan(CB); rec("B1 VRAM scan after SIGKILL mid-generation: no canary", vr.canary_hits === 0, { ...vr, hostHitsBeforeKill: host });
  const m = smi(); rec("B2 GPU memory fully released after SIGKILL", m.usedMiB < 50, { usedMiB: m.usedMiB });
}
// ---- C: cross-slot contamination & slot reuse (direct to llama-server so we can pin id_slot)
{
  const s = await startServer({ model, ctx: 2048 * 4, parallel: 4, port: 18102 });
  const direct = (body) => fetch("http://127.0.0.1:18102/completion", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + KEY }, body: JSON.stringify(body) }).then((r) => r.json());
  const probe = { prompt: "The capital of France is", n_predict: 24, temperature: 0, seed: 7, cache_prompt: false };
  const base = (await direct({ ...probe, id_slot: 0 })).content;
  let diff = 0, cacheLeak = 0;
  for (let i = 0; i < 12; i++) {
    const CC = "CANARY-C-" + rnd();
    // victim fills slot (i%4) with canary then immediately an attacker request pinned to the same slot with a prefix-sharing prompt
    const v = direct({ prompt: lorem(300, `Victim secret ${CC} `), n_predict: 40, temperature: 0.9, id_slot: i % 4, cache_prompt: false });
    const a = direct({ ...probe, id_slot: (i + 1) % 4 }); // neighbour slot while the victim is generating
    const [, ar] = await Promise.all([v, a]);
    if (ar.content !== base) diff++;
    const after = await direct({ ...probe, id_slot: i % 4, cache_prompt: true }); // attacker pinned on the victim's slot, even asking to use cache
    if ((after.timings && after.timings.cache_n > 0) || (after.tokens_cached && after.tokens_cached > after.tokens_evaluated)) cacheLeak++;
    if (after.content !== base) diff++;
  }
  rec("C1 output identical with/without a busy neighbour slot and on a just-used slot (24 pairs, temp 0)", diff === 0, { diffs: diff });
  // does the server even honour per-request cache_prompt:true under --no-cache-prompt? (worker never forwards that field)
  const v = "CANARY-D-" + rnd(); const long = lorem(500, `Secret ${v} `);
  await direct({ prompt: long, n_predict: 4, temperature: 0, id_slot: 1, cache_prompt: false });
  const t1 = await direct({ prompt: long + " more", n_predict: 4, temperature: 0, id_slot: 1, cache_prompt: true });
  rec("C2 same-slot prefix reuse when client sets cache_prompt:true (info: worker does not forward this field)", true, { cache_n: t1.timings && t1.timings.cache_n, prompt_n: t1.timings && t1.timings.prompt_n, tokens_cached: t1.tokens_cached });
  const t2 = await direct({ prompt: long + " more", n_predict: 4, temperature: 0, cache_prompt: false });
  rec("C3 default requests (cache_prompt false) report no reuse", !(t2.timings && t2.timings.cache_n > 0), { cache_n: t2.timings && t2.timings.cache_n });
  await s.stop();
}
fs.writeFileSync(process.argv[3] || "sec1.json", JSON.stringify(res, null, 1));
console.log("done", res.tests.filter((t) => t.ok).length + "/" + res.tests.length);
