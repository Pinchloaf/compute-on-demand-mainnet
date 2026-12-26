// Steering 2026-12-12: per-provider rolling window for text-judge results (thresholds.json) and free-VRAM capability tiers.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JudgeWindow, loadWindowRules, prefixMatch, applyTextWindow, isTextJudgement } from "../src/judge-window.js";
import { judge } from "../src/verify.js";
import { capsMaskFrom, capsFromMask, advertisedVramGb } from "../src/chain.js";
import { capabilityKeys } from "../src/p2p.js";

const failV = { providerCorrect: false, verifiable: true, method: "content-overlap", detail: "content-word F1 0.20 (min 0.5)" };
const passV = { providerCorrect: true, verifiable: true, method: "content-overlap", detail: "content-word F1 0.90" };
const A = "The capital of France is Paris, a city on the Seine known for the Eiffel Tower and the Louvre museum.";
const B = "Paris is the capital. It has many museums and lies on a river in the north of the country, people say.";

test("window rules come from thresholds.json: 15 of 20 judge passes, 4 of 10 prefix matches, 80 characters", () => {
  const r = loadWindowRules();
  assert.deepEqual(r, { judgeN: 20, judgeMin: 15, prefixN: 10, prefixMin: 4, prefixChars: 80 });
  const raw = JSON.parse(fs.readFileSync(new URL("../scripts/judge-bench/thresholds.json", import.meta.url), "utf8"));
  assert.equal(raw.windows.find((w) => w.n === 20).judge.t, r.judgeMin);
  assert.equal(raw.windows.find((w) => w.n === 10).prefix.t, r.prefixMin);
});

test("a single failed text-judge check is never penalised (first check, and after a clean history)", () => {
  const w = new JudgeWindow();
  const v = applyTextWindow(w, "0xP", failV, A, B);
  assert.equal(v.providerCorrect, true);
  assert.equal(v.softened, true);
  assert.match(v.detail, /single failed text-judge check is not penalised/);
  for (let i = 0; i < 25; i++) applyTextWindow(w, "0xQ", passV, A, A);
  const v2 = applyTextWindow(w, "0xQ", failV, A, B);
  assert.equal(v2.providerCorrect, true, "one miss after 25 passes stands");
  assert.equal(w.status("0xQ").flagged, false);
});

test("flag at fewer than 15 of the last 20 judge passes (window must be full)", () => {
  const w = new JudgeWindow();
  // 14 fails in a row but window not full yet (prefix hits keep the prefix rule quiet): never flagged before 20
  for (let i = 0; i < 6; i++) w.record("0xA", { judgePass: false, prefixHit: true });
  assert.equal(w.status("0xA").flagged, false, "6 checks: window not full");
  for (let i = 0; i < 14; i++) w.record("0xA", { judgePass: true, prefixHit: true });
  let st = w.status("0xA");
  assert.equal(st.judge.n, 20);
  assert.equal(st.judge.pass, 14);
  assert.equal(st.flagged, true, "14/20 < 15");
  w.record("0xA", { judgePass: true, prefixHit: true }); // oldest fail drops out: 15/20
  st = w.status("0xA");
  assert.equal(st.judge.pass, 15);
  assert.equal(st.flagged, false, "15/20 is fine");
  // once flagged, a failed similarity check is ruled wrong
  const w2 = new JudgeWindow();
  for (let i = 0; i < 19; i++) w2.record("0xB", { judgePass: i % 3 !== 0, prefixHit: true }); // 12/19 pass
  const v = applyTextWindow(w2, "0xB", failV, A, A);
  assert.equal(v.providerCorrect, false);
  assert.match(v.detail, /flagged by its rolling window/);
});

test("flag at fewer than 4 of the last 10 first-80-character matches", () => {
  const w = new JudgeWindow();
  for (let i = 0; i < 10; i++) w.record("0xC", { judgePass: true, prefixHit: i < 3 });
  let st = w.status("0xC");
  assert.equal(st.prefix.hit, 3);
  assert.equal(st.flagged, true);
  assert.match(st.reasons[0], /3 of the last 10 answers matched the re-run on the first 80 characters/);
  const w2 = new JudgeWindow();
  for (let i = 0; i < 10; i++) w2.record("0xD", { judgePass: true, prefixHit: i < 4 });
  assert.equal(w2.status("0xD").flagged, false, "4/10 is fine");
});

test("simulated substitute model (bench rates: 43.5% judge, 5.5% prefix) is flagged; honest cross-hardware (91.5%/76%) is not", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const sub = new JudgeWindow(), hon = new JudgeWindow();
  let subFlag = 0, honFlag = 0;
  for (let i = 0; i < 200; i++) {
    if (sub.record("s", { judgePass: rnd() < 0.435, prefixHit: rnd() < 0.055 }).flagged) subFlag++;
    if (hon.record("h", { judgePass: rnd() < 0.975, prefixHit: rnd() < 0.875 }).flagged) honFlag++;
  }
  assert.ok(subFlag >= 180, "substitute flagged almost always once the window fills: " + subFlag);
  assert.equal(honFlag, 0, "honest provider never flagged");
});

test("prefix match compares the whitespace-normalised first 80 characters", () => {
  assert.equal(prefixMatch(A, A + " extra tail"), true);
  assert.equal(prefixMatch("  " + A.replace(/ /g, "  "), A), true);
  assert.equal(prefixMatch(A, B), false);
  assert.equal(prefixMatch("", A), false);
});

test("objective failures (empty, wrong model, sampled) are untouched by the window", () => {
  const w = new JudgeWindow();
  const empty = judge("llm_chat", { messages: [] }, { type: "text", text: "" }, { type: "text", text: A });
  assert.equal(isTextJudgement(empty), false);
  assert.equal(applyTextWindow(w, "0xE", empty, "", A).providerCorrect, false);
  const model = judge("llm_chat", { model: "m1" }, { type: "text", text: A, model: "m2" }, { type: "text", text: A });
  assert.equal(applyTextWindow(w, "0xE", model, A, A).providerCorrect, false);
  assert.equal(w.status("0xE").judge.n, 0, "nothing recorded");
});

test("windows persist across restarts (0600 file) and stay bounded", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jw-"));
  const f = path.join(dir, "judge-windows.json");
  const w = new JudgeWindow({ file: f });
  for (let i = 0; i < 30; i++) w.record("0xF", { judgePass: i % 2 === 0, prefixHit: false });
  const w2 = new JudgeWindow({ file: f });
  assert.deepEqual(w2.status("0xF"), w.status("0xF"));
  assert.equal(w2.status("0xF").judge.n, 20);
  if (process.platform !== "win32") assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test("provider caps advertise FREE VRAM: a 12 GB card with 3 GB free gets no 8/12 GB tier", () => {
  const busy = [{ name: "RTX 3060", vramGb: 12, vramFreeGb: 3.1 }];
  assert.equal(advertisedVramGb(busy[0]), 3.1);
  const m = capsFromMask(capsMaskFrom({ runnable: ["llm_chat"], gpus: busy }));
  assert.ok(!m.includes("gpu8") && !m.includes("gpu12"), m.join(","));
  const keys = capabilityKeys({ gpus: busy, runnable: ["llm_chat"] });
  assert.ok(!keys.some((k) => /^\/cod\/gpu\/(8|12)gb$/.test(k)) && !keys.includes("/cod/gpu/4gb"), keys.join(","));
  const idle = [{ name: "GTX 1070", vramGb: 8, vramFreeGb: 7.8 }];
  assert.ok(capabilityKeys({ gpus: idle }).includes("/cod/gpu/4gb"));
  assert.ok(!capabilityKeys({ gpus: idle }).includes("/cod/gpu/8gb"), "7.8 free is below the 8 GB tier");
  // no free reading (older detector): falls back to the total
  assert.ok(capsFromMask(capsMaskFrom({ gpus: [{ name: "x", vramGb: 12 }] })).includes("gpu12"));
});
