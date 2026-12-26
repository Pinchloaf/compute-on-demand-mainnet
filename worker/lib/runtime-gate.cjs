"use strict";
// fix-ops-w1 D-01 / D-02 / AMD: version gate for the container stack a hosted session runs on.
// Floors and sources live in min-versions.json (shipped with the worker, updated per advisory). Pure functions: the
// callers (hosting.cjs detect) read the versions from docker / nvidia-ctk / ROCm and pass them in.
const FLOORS = require("./min-versions.json");

/** "1.4.0-0ubuntu1" -> {nums:[1,4,0], pre:null}; "1.4.0-rc.3" / "1.4.0~rc3" -> pre:["rc",3]; null when unparseable. */
function parseVersion(v) {
  const m = String(v || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)(?:\.(\d+))?(.*)$/);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
  const rest = m[4] || "";
  // pre-release: -rc.3, -rc3, ~rc.3, -beta.1 ... A distro revision (-0ubuntu1, -1, +dfsg, .el9) is NOT a pre-release.
  const p = rest.match(/^[-~.]?(rc|alpha|beta|pre)\.?(\d+)?/i);
  return { nums, pre: p ? [p[1].toLowerCase(), Number(p[2] || 0)] : null, raw: String(v) };
}
function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] < b.nums[i] ? -1 : 1;
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1; // final > any pre-release
  if (!b.pre) return -1;
  if (a.pre[0] !== b.pre[0]) return a.pre[0] < b.pre[0] ? -1 : 1; // alpha < beta < pre < rc
  return a.pre[1] === b.pre[1] ? 0 : a.pre[1] < b.pre[1] ? -1 : 1;
}
const line = (p) => p.nums[0] * 1e6 + p.nums[1];
/** Is version v patched against an advisory with this fixed list (one entry per major.minor line)? */
function patched(v, fixed) {
  const p = typeof v === "string" ? parseVersion(v) : v;
  if (!p) return false;
  const fx = fixed.map(parseVersion);
  const same = fx.find((f) => line(f) === line(p));
  if (same) return cmp(p, same) >= 0;
  return fx.every((f) => line(p) > line(f)); // a newer line than every fixed one; an older or in-between line is not
}
/**
 * Check one component. Returns { ok, version, refused: [advisory ids], warnings: [text], reason }.
 * opts.verified: an exact version string the owner has verified (distro backport); accepted with a warning.
 */
function check(component, version, opts = {}) {
  const f = FLOORS[component];
  if (!f) throw Error("unknown component " + component);
  const label = { runc: "runc", nvidiaContainerToolkit: "NVIDIA Container Toolkit", rocm: "ROCm" }[component];
  const envName = { runc: "COD_RUNC_VERIFIED", nvidiaContainerToolkit: "COD_NVIDIA_CTK_VERIFIED", rocm: "COD_ROCM_VERIFIED" }[component];
  const p = parseVersion(version);
  if (opts.verified && version && String(opts.verified).trim() === String(version).trim()) {
    return { ok: true, version, refused: [], warnings: [label + " " + version + " accepted because the owner set it as verified (" + envName + "); the worker cannot check distro backports itself"], reason: null };
  }
  if (!p) return { ok: false, version: version || null, refused: [], warnings: [], reason: label + " version could not be read (" + JSON.stringify(version || null) + "); refusing until it can be checked against known container escapes (or set " + envName + " to the exact version after checking it yourself)" };
  const refused = f.refuse.filter((a) => !patched(p, a.fixed));
  const warnings = f.warn.filter((a) => !patched(p, a.fixed)).map((a) => label + " " + version + ": " + a.id + " (" + a.what + "); fixed in " + a.fixed.join(" / ") + " - " + a.url);
  const reason = refused.length
    ? label + " " + version + " is vulnerable to " + refused.map((a) => [...a.cves, a.id].join("/") + " (" + a.what + ")").join("; ") + ". Update " + label + " to " + [...new Set(refused.flatMap((a) => a.fixed))].join(" / ") + " or newer (or set " + envName + " to this exact version if your distro backported the fixes). Sources: " + refused.map((a) => a.url).join(" ")
    : null;
  return { ok: !refused.length, version, refused: refused.map((a) => a.id), warnings, reason };
}
module.exports = { FLOORS, parseVersion, cmp, patched, check };
