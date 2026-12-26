#!/usr/bin/env node
// S-01 (fix-ops-w1): npm supply-chain gate for CI. Fails on
//   1. a known-compromised package version in any lockfile (chalk/debug & co. Sept 2025 hijack; list below with source), and
//   2. a package version published less than --min-age-days ago (default 7) that is NEW or CHANGED versus a base lockfile:
//      freshly hijacked releases are usually caught and pulled within days (cooldown, same idea as Dependabot's).
// npm audit / npm audit signatures / osv-scanner run beside it in CI (.github/workflows/ci.yml) and cover the advisory DBs.
// Usage: node scripts/security/lockfile-check.mjs <lockfile> [--base <old lockfile>] [--min-age-days 7] [--no-age]
import fs from "node:fs";

// https://www.stepsecurity.io/blog/20-popular-npm-packages-compromised-chalk-debug-strip-ansi-color-convert-wrap-ansi (2025-09-08)
export const KNOWN_BAD = {
  "ansi-styles": ["6.2.2"], "strip-ansi": ["7.1.1"], "ansi-regex": ["6.2.1"], debug: ["4.4.2"], "color-convert": ["3.1.1"], "color-name": ["2.0.1"],
  "supports-color": ["10.2.1"], chalk: ["5.6.1"], "wrap-ansi": ["9.0.1"], "slice-ansi": ["7.1.1"], color: ["5.0.1"], "color-string": ["2.1.1"],
  "is-arrayish": ["0.3.3"], "simple-swizzle": ["0.2.3"], "supports-hyperlinks": ["4.1.1"], "has-ansi": ["6.0.1"], "chalk-template": ["1.1.1"], backslash: ["0.2.1"],
};
/** name@version pairs from an npm v2/v3 lockfile (packages map) or v1 (dependencies tree). */
export function entries(lock) {
  const out = new Map();
  for (const [p, v] of Object.entries(lock.packages || {})) {
    if (!p || !v || !v.version || v.link) continue;
    const name = v.name || p.slice(p.lastIndexOf("node_modules/") + "node_modules/".length);
    out.set(name + "@" + v.version, { name, version: v.version, resolved: v.resolved || null });
  }
  const walk = (deps) => { for (const [name, v] of Object.entries(deps || {})) { if (v && v.version) out.set(name + "@" + v.version, { name, version: v.version, resolved: v.resolved || null }); walk(v.dependencies); } };
  if (!lock.packages) walk(lock.dependencies);
  return [...out.values()];
}
async function registryTime(name, version) {
  const r = await fetch("https://registry.npmjs.org/" + name.replace("/", "%2F"), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("registry " + r.status + " for " + name);
  const j = await r.json();
  return j.time && j.time[version] ? Date.parse(j.time[version]) : null;
}
/** Returns { problems: [text], checked } ; publishTime(name, version) -> ms epoch (injectable for tests). */
export async function check(lock, { base = null, minAgeDays = 7, age = true, now = Date.now(), publishTime = registryTime, knownBad = KNOWN_BAD } = {}) {
  const problems = [];
  const list = entries(lock);
  for (const e of list) if ((knownBad[e.name] || []).includes(e.version)) problems.push("known-compromised " + e.name + "@" + e.version + " (npm hijack 2025-09-08)");
  for (const e of list) if (e.resolved && !/^https:\/\/registry\.npmjs\.org\//.test(e.resolved) && !/^(file:|git\+https:\/\/github\.com\/)/.test(e.resolved)) problems.push("unexpected source for " + e.name + "@" + e.version + ": " + e.resolved);
  let changed = list;
  if (base) { const old = new Set(entries(base).map((e) => e.name + "@" + e.version)); changed = list.filter((e) => !old.has(e.name + "@" + e.version)); }
  if (age) {
    const queue = [...changed];
    const worker = async () => { for (let e; (e = queue.shift()); ) {
      let t = null;
      try { t = await publishTime(e.name, e.version); } catch (err) { problems.push("could not read the publish time of " + e.name + "@" + e.version + ": " + err.message); continue; }
      if (t != null && now - t < minAgeDays * 864e5) problems.push(e.name + "@" + e.version + " was published " + ((now - t) / 864e5).toFixed(1) + " days ago (< " + minAgeDays + "-day cooldown)");
    } };
    await Promise.all(Array.from({ length: 8 }, worker));
  }
  return { problems, checked: list.length, ageChecked: age ? changed.length : 0 };
}
if (import.meta.url === "file://" + process.argv[1]) {
  const a = process.argv.slice(2);
  const opt = (k) => { const i = a.indexOf("--" + k); return i >= 0 ? a[i + 1] : null; };
  const file = a.find((x, i) => !x.startsWith("--") && !(i > 0 && a[i - 1].startsWith("--") && !["--no-age"].includes(a[i - 1])));
  const lock = JSON.parse(fs.readFileSync(file, "utf8"));
  const basePath = opt("base");
  const base = basePath && fs.existsSync(basePath) && fs.statSync(basePath).size ? JSON.parse(fs.readFileSync(basePath, "utf8")) : null;
  const r = await check(lock, { base, minAgeDays: Number(opt("min-age-days") || 7), age: !a.includes("--no-age") });
  console.log(file + ": " + r.checked + " packages, " + r.ageChecked + " age-checked" + (base ? " (new/changed vs base)" : ""));
  for (const p of r.problems) console.log("PROBLEM " + p);
  process.exit(r.problems.length ? 1 : 0);
}
