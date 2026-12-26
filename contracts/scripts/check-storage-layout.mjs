#!/usr/bin/env node
// C-13 (lane C, fix plan 2026-12-12): JobEscrow DELEGATECALLs EscrowDisputes, so both must use exactly the storage layout
// of EscrowBase (same slots, offsets, labels and types) and declare no storage of their own. Run on every contract
// change (CI: lane O wires it in .github/workflows; locally: node contracts/scripts/check-storage-layout.mjs).
//   node check-storage-layout.mjs [--root <contracts dir>]   exit 0 = identical, 1 = mismatch, 2 = could not inspect
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const a = process.argv.slice(2);
const i = a.indexOf("--root");
const root = path.resolve(i >= 0 ? a[i + 1] : path.join(here, ".."));
const forge = process.env.FORGE || "forge";
const BASE = "EscrowBase";
const DELEGATING = ["JobEscrow", "EscrowDisputes"];

function layout(name) {
  let out;
  try {
    out = execFileSync(forge, ["inspect", name, "storageLayout", "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
  } catch (e) {
    console.error("cannot inspect " + name + ": " + String(e.stderr || e.message).slice(-800));
    process.exit(2);
  }
  const j = JSON.parse(out.slice(out.indexOf("{")));
  // ast ids differ between contracts; compare the shape only
  const norm = (t) => String(t).replace(/\)\d+/g, ")");
  return (j.storage || []).map((s) => ({ key: s.slot + ":" + s.offset, label: s.label, type: norm(s.type) }));
}

const base = layout(BASE);
let bad = 0;
for (const n of DELEGATING) {
  const l = layout(n);
  const max = Math.max(l.length, base.length);
  for (let k = 0; k < max; k++) {
    const x = base[k], y = l[k];
    const fx = x && x.key + " " + x.label + " " + x.type, fy = y && y.key + " " + y.label + " " + y.type;
    if (fx !== fy) {
      bad++;
      console.error(n + " slot mismatch #" + k + ": " + BASE + " has " + (fx || "(nothing)") + ", " + n + " has " + (fy || "(nothing)"));
    }
  }
}
if (bad) {
  console.error("FAIL: storage layouts differ (" + bad + " entries). A delegatecall module must not add or reorder storage.");
  process.exit(1);
}
console.log("OK: " + DELEGATING.join(" and ") + " match " + BASE + " (" + base.length + " entries)");
