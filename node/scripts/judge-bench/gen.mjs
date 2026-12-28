#!/usr/bin/env node
// Runs the bench prompts against one OpenAI-compatible server (llama-server / LM Studio) at temperature 0 and a fixed seed,
// one JSON line per prompt (resumable). Usage: node gen.mjs --url http://127.0.0.1:18431 --label q3-4b_cuda --out out/x.jsonl [--limit N] [--max-tokens 128]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prompts } from "./prompts.mjs";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const url = arg("url", "http://127.0.0.1:18431"), label = arg("label", "run"), out = arg("out", path.join(HERE, "out", label + ".jsonl"));
const limit = Number(arg("limit", 200)), maxTokens = Number(arg("max-tokens", 128)), seed = Number(arg("seed", 42));
async function main() {
  if (!Number.isInteger(limit) || limit < 0) { console.error("invalid --limit: expected a non-negative integer"); process.exit(1); }
  if (!Number.isInteger(maxTokens) || maxTokens < 1) { console.error("invalid --max-tokens: expected a positive integer"); process.exit(1); }
  if (!Number.isInteger(seed)) { console.error("invalid --seed: expected an integer"); process.exit(1); }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const done = new Set();
  if (fs.existsSync(out)) {
    let raw = fs.readFileSync(out, "utf8");
    if (raw && !raw.endsWith("\n")) { fs.appendFileSync(out, "\n"); raw += "\n"; } // BUG-051: do not glue the next record onto a last line without a newline
    const rows = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const labels = [...new Set(rows.map((r) => r.label).filter(Boolean))];
    if (labels.length && (labels.length > 1 || labels[0] !== label)) {
      console.error(`resume label mismatch: ${out} contains ${labels.join(", ")} but --label is ${label}`);
      process.exit(1);
    }
    for (const r of rows) if (!r.label || r.label === label) done.add(r.id);
  }
  const list = prompts().slice(0, limit);
  const t0 = Date.now();
  for (const p of list) {
    if (done.has(p.id)) continue;
    const body = { model: "bench", messages: p.messages, temperature: 0, seed, max_tokens: maxTokens, top_k: 1 };
    let j, tries = 0;
    for (;;) {
      try {
        const r = await fetch(url + "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(600000) });
        j = await r.json();
        if (!r.ok) throw new Error(JSON.stringify(j).slice(0, 200));
        break;
      } catch (e) { if (++tries > 3) throw e; await new Promise((r) => setTimeout(r, 3000)); }
    }
    const c = j.choices[0];
    fs.appendFileSync(out, JSON.stringify({ id: p.id, cat: p.cat, label, text: c.message.content, finish_reason: c.finish_reason, tokens: j.usage && j.usage.completion_tokens }) + "\n");
  }
  console.log(label, "done", list.length, "prompts in", Math.round((Date.now() - t0) / 1000), "s");
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
