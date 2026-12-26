// Reviewer / hunter build sandbox (red-team round 1, reviewer build hardening). A proposal's sources are attacker-written:
// its foundry.toml, tests and scripts must not reach the reviewer's keys, network or files. Every forge run of proposal
// code goes through sandboxedForge():
//  - the proposal's foundry.toml is NOT used: a sanitized config is generated (ffi = false, fs_permissions = [], offline,
//    no rpc_endpoints / etherscan, pinned solc binary, out/cache on a scratch tmpfs);
//  - bubblewrap: no network (own net namespace), empty environment (no keys, no RPC urls), the source tree read-only,
//    no home directory (a fresh tmpfs), only /usr, /lib*, the pinned forge + solc binaries and the source mounted;
//  - pinned toolchain: forge and solc versions must match PINNED or the run is refused;
//  - wall-time (timeout -k) and memory (prlimit --as) limits.
//  - AUDIT-2 A2-07/A2-18: the tree is first copied to a fresh staging dir (symlinks and special files refused, every
//    dotfile such as .env dropped), FOUNDRY_* safety switches are forced in the environment (env wins over dotenv and the
//    config), forge gets --config-path to the sanitized toml, solc is forced, each run gets a fresh output dir (no shared
//    writable cache), /tmp, HOME and /work are size-limited tmpfs, and CPU seconds / file size / nice are bounded.
//  - AUDIT-3 A3-02/A3-11: inline "forge-config" other than fuzz/invariant runs/depth refuses the tree; hardlinks refuse the
//    tree and files are copied from an O_NOFOLLOW fd; no host directory is writable while forge runs (artifacts are
//    streamed out on a pipe after forge exits, then validated and size-capped).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

export const PINNED = { forge: "1.10.1", solc: "0.8.28" };
export const DEFAULT_FORGE = process.env.FORGE_BIN || path.join(os.homedir(), ".foundry/bin/forge");
export const DEFAULT_SOLC = process.env.COD_SOLC_BIN || path.join(os.homedir(), ".solc-select/artifacts/solc-" + PINNED.solc + "/solc-" + PINNED.solc);

const KEEP = new Set(["src", "test", "script", "libs", "optimizer", "optimizer_runs", "via_ir", "evm_version", "remappings"]);
const safePath = (v) => typeof v === "string" && !v.includes("..") && !path.isAbsolute(v) && /^[\w./-]+$/.test(v);

/** A5-02: optimizer_runs is a compile-time knob the proposer controls; above OPT_RUNS_MAX the tree is refused (clamping
 * would silently change the initcode and fail BUILD with a confusing hash mismatch). The build-time limit
 * (reviewer.js MAX_BUILD_MS) bounds every other way to inflate compile time, via_ir included. */
export const OPT_RUNS_MAX = 100_000;
function optRuns(v) {
  if (Number(v) > OPT_RUNS_MAX) throw Object.assign(new Error("refused: optimizer_runs " + v + " is above " + OPT_RUNS_MAX), { refused: true });
  return v;
}
/** Read the few keys of [profile.default] that a build needs (paths must stay inside the tree); everything else is dropped. */
export function sanitizedConfig(origToml = "") {
  const out = {};
  const tables = []; // [[profile.default.additional_compiler_profiles]] / [[profile.default.compilation_restrictions]]
  let inDefault = false, table = null;
  for (const raw of String(origToml).split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const arr = /^\[\[\s*profile\.default\.(additional_compiler_profiles|compilation_restrictions)\s*\]\]$/.exec(line);
    if (arr) { table = { kind: arr[1], kv: {} }; tables.push(table); inDefault = false; continue; }
    const sub = /^\[\s*profile\.default\.(invariant|fuzz)\s*\]$/.exec(line);
    if (sub) { table = { kind: sub[1], sub: true, kv: {} }; tables.push(table); inDefault = false; continue; }
    const sec = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (sec) { inDefault = sec[1].trim() === "profile.default"; table = null; continue; }
    if (table) {
      // only compiler-shape keys survive (no ffi / fs / rpc / paths outside the tree)
      const kv = /^([A-Za-z_]+)\s*=\s*(.+)$/.exec(line);
      if (!kv) continue;
      const [k, v] = [kv[1], kv[2].trim()];
      if ((k === "via_ir" || k === "optimizer") && (v === "true" || v === "false")) table.kv[k] = v;
      else if (k === "optimizer_runs" && /^\d{1,9}$/.test(v)) table.kv[k] = optRuns(v);
      else if (table.sub && (k === "runs" || k === "depth") && /^\d{1,7}$/.test(v)) table.kv[k] = v;
      else if (k === "name" && /^"[\w-]{1,32}"$/.test(v)) table.kv[k] = v;
      else if (k === "paths" && /^"[\w./{},*-]{1,200}"$/.test(v) && !v.includes("..") && !v.startsWith('"/')) table.kv[k] = v;
      continue;
    }
    if (!inDefault) continue;
    const kv = /^([A-Za-z_]+)\s*=\s*(.+)$/.exec(line);
    if (!kv || !KEEP.has(kv[1])) continue;
    const k = kv[1], v = kv[2].trim();
    if (k === "optimizer" || k === "via_ir") { if (v === "true" || v === "false") out[k] = v; }
    else if (k === "optimizer_runs") { if (/^\d{1,9}$/.test(v)) out[k] = optRuns(v); }
    else if (k === "evm_version") { if (/^"(cancun|shanghai|paris|london|prague)"$/.test(v)) out[k] = v; }
    else if (k === "libs" || k === "remappings") {
      const items = [...v.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
      const ok = k === "libs" ? items.every(safePath) : items.every((r) => /^[\w@./-]+=[\w./-]+$/.test(r) && safePath(r.split("=")[1]));
      if (ok && /^\[.*\]$/.test(v)) out[k] = "[" + items.map((x) => JSON.stringify(x)).join(", ") + "]";
    } else { const m = /^"([^"]*)"$/.exec(v); if (m && safePath(m[1])) out[k] = JSON.stringify(m[1]); }
  }
  const lines = ["[profile.default]"];
  for (const [k, v] of Object.entries(out)) lines.push(k + " = " + v);
  lines.push('out = "/work/out"', 'cache_path = "/work/cache"', 'solc = "/opt/solc/solc"', "offline = true", "ffi = false", "fs_permissions = []", "auto_detect_solc = false", 'evm_version = ' + (out.evm_version || '"cancun"'));
  // de-duplicate evm_version
  const seen = new Set();
  let text = lines.filter((l) => { const k = l.split("=")[0].trim(); if (seen.has(k) && k !== "[profile.default]") return false; seen.add(k); return true; }).join("\n") + "\n";
  for (const t of tables) {
    if (!Object.keys(t.kv).length) continue;
    text += (t.sub ? "\n[profile.default." + t.kind + "]\n" : "\n[[profile.default." + t.kind + "]]\n") + Object.entries(t.kv).map(([k, v]) => k + " = " + v).join("\n") + "\n";
  }
  return text;
}

export function toolchainVersions({ forgeBin = DEFAULT_FORGE, solcBin = DEFAULT_SOLC } = {}) {
  const f = /Version:\s*([\d.]+)/.exec(execFileSync(forgeBin, ["--version"], { encoding: "utf8" }))?.[1];
  const s = /Version:\s*([\d.]+)/.exec(execFileSync(solcBin, ["--version"], { encoding: "utf8" }))?.[1];
  return { forge: f, solc: s };
}

export const LIMITS = { files: 50_000, bytes: 500 * 1024 * 1024, workMB: 2048, tmpMB: 512, fileMB: 1024, artifactMB: 512, artifactFiles: 20_000 };
/** A3-02: the only inline config forge may see: fuzz / invariant runs and depth. Any other "forge-config" refuses the tree.
 * A4-02: the values are capped (runs <= INLINE_MAX.runs, depth <= INLINE_MAX.depth), and a hunter PROOF file may carry no
 * inline config at all (proof: true): a proof's fuzz/invariant effort is fixed by PROOF_ENV, so a junk proof cannot burn
 * the reviewer's whole per-run timeout with "default.fuzz.runs = 999999". */
const INLINE_OK = /^\s*\/\/\/\s*forge-config:\s*default\.(fuzz|invariant)\.(runs|depth)\s*=\s*(\d{1,6})\s*$/;
export const INLINE_MAX = { runs: 10_000, depth: 1_000 };
export function inlineConfigProblem(text, { proof = false } = {}) {
  if (!/forge-config/i.test(text)) return null;
  for (const line of String(text).split(/\r?\n|\r|\u2028|\u2029/)) {
    if (!/forge-config/i.test(line)) continue;
    const m = INLINE_OK.exec(line);
    if (proof || !m || Number(m[3]) > INLINE_MAX[m[2]]) return line.trim().slice(0, 120);
  }
  return null;
}
/** A4-02: fixed fuzz / invariant effort and a gas ceiling for hunter proof runs (env beats foundry.toml; inline config is
 * refused in proof files). A genuine proof is a deterministic test or a short fuzz; it does not need more. */
export const PROOF_ENV = { FOUNDRY_FUZZ_RUNS: "256", FOUNDRY_INVARIANT_RUNS: "32", FOUNDRY_INVARIANT_DEPTH: "64", FOUNDRY_GAS_LIMIT: "500000000" }; // I5-2: per call; with <= PROOF_MAX_TESTS deterministic tests (+ setUp each) a proof run burns at most 2 x 8 x 5e8 gas
const SKIP_TOP = new Set(["out", "cache", "artifacts", "forge-cache", "node_modules", "broadcast"]);

/** A2-07: the node's own secrets (keystore, wallet-unlock secret, gov commits) live under these roots; a tree there is refused. */
export function secretRoots(env = process.env) {
  return [env.COD_HOME, path.join(os.homedir(), ".cod-node"), path.join(os.homedir(), ".ssh"), path.join(os.homedir(), ".foundry", "keystores")].filter(Boolean).map((p) => path.resolve(p));
}

/**
 * A2-07: copy the proposal tree into a fresh staging directory. Symlinks (anywhere) and special files are REFUSED, every
 * dotfile / dot-directory (.env, .git, .foundry ...) is dropped, and the size is bounded. The sandbox only ever sees this copy.
 */
export function stageTree(srcDir, dest, limits = LIMITS) {
  const root = fs.realpathSync(srcDir);
  for (const s of secretRoots()) if (root === s || root.startsWith(s + path.sep)) throw new Error("refused: the tree is inside a node secret directory");
  let files = 0, bytes = 0;
  const walk = (from, to, top) => {
    fs.mkdirSync(to, { recursive: true, mode: 0o755 });
    for (const e of fs.readdirSync(from)) {
      if (e.startsWith(".")) continue; // .env (FOUNDRY_* via dotenv), .git, editor files: never staged
      if (top && SKIP_TOP.has(e)) continue;
      const a = path.join(from, e), b = path.join(to, e);
      const st = fs.lstatSync(a);
      if (st.isSymbolicLink()) throw new Error("refused: the tree contains a symlink (" + path.relative(root, a) + ")");
      if (st.isDirectory()) walk(a, b, false);
      else if (st.isFile()) {
        if (++files > limits.files) throw new Error("refused: more than " + limits.files + " files");
        // A3-11: open without following a link swapped in after lstat, re-check on the fd, refuse hardlinks, copy from the fd
        let fd;
        try { fd = fs.openSync(a, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) { throw new Error("refused: cannot open " + path.relative(root, a) + " without following links"); }
        let data;
        try {
          const fst = fs.fstatSync(fd);
          if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) throw new Error("refused: " + path.relative(root, a) + " changed while staging");
          if (fst.nlink !== 1) throw new Error("refused: the tree contains a hardlink (" + path.relative(root, a) + ")");
          if ((bytes += fst.size) > limits.bytes) throw new Error("refused: the tree is larger than " + limits.bytes + " bytes");
          data = fs.readFileSync(fd);
        } finally { fs.closeSync(fd); }
        if (e.endsWith(".sol")) { const bad = inlineConfigProblem(data.toString("utf8")); if (bad) throw new Error("refused: inline forge-config in " + path.relative(root, a) + ": " + bad); }
        fs.writeFileSync(b, data, { mode: 0o444, flag: "wx" }); // data only: nothing in the tree is executable inside the sandbox
      } else throw new Error("refused: special file in the tree (" + path.relative(root, a) + ")");
    }
  };
  walk(root, dest, true);
  return { files, bytes };
}

/** The bwrap argv for one sandboxed forge run (exported for tests / audit). stage = the staged tree (sanitized foundry.toml in it). */
export function sandboxArgv({ stage, forgeBin = DEFAULT_FORGE, solcBin = DEFAULT_SOLC, args = ["test"], limits = LIMITS, proofRun = false }) {
  const ro = (a, b = a) => ["--ro-bind", a, b];
  const MB = (n) => String(n * 1024 * 1024);
  // A2-07: no env from anywhere but here. Env vars win over dotenv and the config file, so the safety switches are
  // set both in the sanitized foundry.toml and here.
  const env = { PATH: "/usr/bin:/bin", HOME: "/home/sb", NO_COLOR: "1", FOUNDRY_PROFILE: "default", FOUNDRY_FFI: "false", FOUNDRY_FS_PERMISSIONS: "[]",
    FOUNDRY_SOLC: "/opt/solc/solc", FOUNDRY_OFFLINE: "true", FOUNDRY_AUTO_DETECT_SOLC: "false", FOUNDRY_OUT: "/work/out", FOUNDRY_CACHE_PATH: "/work/cache", FOUNDRY_CONFIG: "/src/foundry.toml", ...(proofRun ? PROOF_ENV : {}) };
  const bw = ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"];
  for (const [k, v] of Object.entries(env)) bw.push("--setenv", k, v);
  bw.push(...ro("/usr"));
  for (const d of ["/lib", "/lib64", "/bin", "/sbin"]) if (fs.existsSync(d)) bw.push(...(fs.lstatSync(d).isSymbolicLink() ? ["--symlink", fs.readlinkSync(d), d] : ro(d)));
  // A2-18 / A3-02: only sized tmpfs are writable; NO host directory is mounted writable at any time. The staged copy and
  // the pinned binaries are read-only. After forge exits, the shell streams the artifacts as a ustar archive on fd 3
  // (closed for forge itself); the parent caps and validates it (readArtifacts).
  bw.push("--proc", "/proc", "--dev", "/dev",
    "--size", MB(limits.tmpMB), "--tmpfs", "/tmp", "--size", MB(16), "--tmpfs", "/home/sb", "--size", MB(limits.workMB), "--tmpfs", "/work",
    ...ro(stage, "/src"), ...ro(forgeBin, "/opt/forge/forge"), ...ro(solcBin, "/opt/solc/solc"),
    "--chdir", "/src", "/bin/sh", "-c", '/opt/forge/forge "$@" --config-path /src/foundry.toml 3>&-; rc=$?; if [ -d /work/out ]; then tar -C /work --format=ustar -cf - out >&3; fi; exit $rc', "sandbox", ...args);
  return bw;
}

/** A3-02: unpack the artifact stream: regular files and directories under out/ only, safe names, size and count caps. */
export function readArtifacts(buf, dest, limits = LIMITS) {
  const seg = /^[\w.@+\-]+$/;
  let off = 0, files = 0, total = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const str = (a, n) => { const s = h.subarray(a, a + n); const z = s.indexOf(0); return s.subarray(0, z < 0 ? n : z).toString("utf8"); };
    const size = parseInt(str(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = str(345, 155), name0 = str(0, 100);
    const name = (prefix ? prefix + "/" : "") + name0;
    if (!Number.isFinite(size) || size < 0) throw new Error("artifacts: bad tar header");
    const parts = name.replace(/\/$/, "").split("/");
    if (parts[0] !== "out" || parts.some((p) => !seg.test(p) || p === "." || p === "..")) throw new Error("artifacts: refused entry " + JSON.stringify(name.slice(0, 80)));
    off += 512;
    if (type === "5") fs.mkdirSync(path.join(dest, ...parts), { recursive: true });
    else if (type === "0") {
      if (++files > limits.artifactFiles || (total += size) > limits.artifactMB * 1024 * 1024) throw new Error("artifacts: over the size cap");
      if (off + size > buf.length) throw new Error("artifacts: truncated");
      fs.mkdirSync(path.join(dest, ...parts.slice(0, -1)), { recursive: true });
      fs.writeFileSync(path.join(dest, ...parts), buf.subarray(off, off + size), { flag: "wx" });
    } else throw new Error("artifacts: refused entry type " + JSON.stringify(type));
    off += Math.ceil(size / 512) * 512;
  }
  return { files, bytes: total };
}

/**
 * Run forge on an untrusted source tree in the sandbox. Returns { code, stdout, stderr, timedOut, workDir, out, refused? }.
 * A2-07: every run stages a fresh copy (no symlinks, hardlinks or dotfiles) and a fresh output dir; nothing is reused.
 * out = the build artifacts (streamed out after forge exits, capped); the caller deletes workDir when done.
 * @param o.srcDir the proposal's project root; o.workDir optional PARENT for the fresh per-run output dir
 */
export async function sandboxedForge({ srcDir, args = ["test"], workDir = null, forgeBin = DEFAULT_FORGE, solcBin = DEFAULT_SOLC, timeoutSec = 15 * 60, memMB = 8192, pinned = PINNED, limits = LIMITS, extraFiles = {}, proofRun = false }) {
  const v = toolchainVersions({ forgeBin, solcBin });
  if (v.forge !== pinned.forge || v.solc !== pinned.solc) return { code: 1, stdout: "", stderr: "", refused: "toolchain not pinned: forge " + v.forge + " / solc " + v.solc + ", want " + pinned.forge + " / " + pinned.solc };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cod-sbx-"));
  fs.chmodSync(tmp, 0o700);
  const stage = path.join(tmp, "src");
  try {
    try { stageTree(srcDir, stage, limits); } catch (e) { return { code: 1, stdout: "", stderr: "", refused: e.message }; }
    for (const [rel, body] of Object.entries(extraFiles)) { // caller-supplied files (hunter proof), relative and inside the stage
      if (!/^[\w/.-]+$/.test(rel) || rel.includes("..") || path.isAbsolute(rel) || rel.split("/").some((p) => p.startsWith("."))) throw new Error("bad extra file path");
      if (rel.endsWith(".sol")) { const bad = inlineConfigProblem(body, { proof: proofRun }); if (bad) return { code: 1, stdout: "", stderr: "", refused: "refused: inline forge-config in " + rel + ": " + bad }; }
      fs.mkdirSync(path.dirname(path.join(stage, rel)), { recursive: true });
      fs.rmSync(path.join(stage, rel), { force: true });
      fs.writeFileSync(path.join(stage, rel), body, { mode: 0o444 });
    }
    let orig = "";
    try { orig = fs.readFileSync(path.join(srcDir, "foundry.toml"), "utf8"); } catch {}
    fs.rmSync(path.join(stage, "foundry.toml"), { force: true });
    let conf;
    try { conf = sanitizedConfig(orig); } catch (e) { return { code: 1, stdout: "", stderr: "", refused: e.message }; }
    fs.writeFileSync(path.join(stage, "foundry.toml"), conf, { mode: 0o444 });
    if (workDir) fs.mkdirSync(workDir, { recursive: true });
    const work = fs.mkdtempSync(path.join(workDir || os.tmpdir(), "cod-sbx-run-")); // fresh per run, never shared
    const exportDir = path.join(work, "export");
    fs.mkdirSync(exportDir);
    const argv = ["-k", "5", String(timeoutSec), "nice", "-n", "10", "prlimit", "--as=" + memMB * 1024 * 1024, "--cpu=" + timeoutSec * 4, "--fsize=" + limits.fileMB * 1024 * 1024, "--nproc=4096", "--", "bwrap", ...sandboxArgv({ stage, forgeBin, solcBin, args, limits, proofRun })];
    const capOut = 64e6, capArt = limits.artifactMB * 1024 * 1024 + 4 * 1024 * 1024;
    const r = await new Promise((resolve) => {
      const ch = spawn("timeout", argv, { env: {}, stdio: ["ignore", "pipe", "pipe", "pipe"] });
      const bufs = { 1: [], 2: [], 3: [] }, lens = { 1: 0, 2: 0, 3: 0 };
      let over = null;
      const take = (n, cap) => (d) => { lens[n] += d.length; if (lens[n] > cap) { over = over || (n === 3 ? "artifacts over the size cap" : "output over the size cap"); ch.kill("SIGKILL"); return; } bufs[n].push(d); };
      ch.stdio[1].on("data", take(1, capOut));
      ch.stdio[2].on("data", take(2, capOut));
      ch.stdio[3].on("data", take(3, capArt));
      ch.on("close", (code, sig) => resolve({ code: code == null ? 1 : code, sig, over, stdout: Buffer.concat(bufs[1]).toString(), stderr: Buffer.concat(bufs[2]).toString(), art: Buffer.concat(bufs[3]) }));
    });
    let artErr = r.over;
    if (!artErr && r.art.length) { try { readArtifacts(r.art, exportDir, limits); } catch (e) { artErr = e.message; } }
    return { code: artErr && r.code === 0 ? 1 : r.code, stdout: r.stdout, stderr: r.stderr + (artErr ? "\n[sandbox] " + artErr : ""), timedOut: r.code === 124, workDir: work, out: path.join(exportDir, "out"), ...(artErr ? { artifactError: artErr } : {}) };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** reviewSet runners that build and test the proposal's tree only inside the sandbox. names: contract names to report. */
export function sandboxRunners({ srcDir, names = [], timeoutSec = 15 * 60, forgeBin = DEFAULT_FORGE, solcBin = DEFAULT_SOLC } = {}) {
  let built = null;
  const build = async () => {
    const r = await sandboxedForge({ srcDir, args: ["build"], timeoutSec, forgeBin, solcBin });
    if (r.refused) throw new Error(r.refused);
    if (r.code !== 0) throw new Error("sandboxed build failed (exit " + r.code + (r.timedOut ? ", timed out" : "") + ")");
    const initcodes = {};
    for (const n of names) {
      const hit = fs.readdirSync(r.out).map((d) => path.join(r.out, d, n + ".json")).find((f) => fs.existsSync(f));
      if (hit) initcodes[n] = JSON.parse(fs.readFileSync(hit, "utf8")).bytecode.object;
    }
    built = r;
    return { initcodes, log: r.stdout.slice(-4000) };
  };
  const tests = async () => {
    const r = await sandboxedForge({ srcDir, args: ["test", "--json"], timeoutSec, forgeBin, solcBin });
    if (r.refused) throw new Error(r.refused);
    let j = null;
    try { j = JSON.parse(r.stdout); } catch {}
    let count = 0, failed = 0;
    for (const suite of Object.values(j || {})) for (const t of Object.values(suite.test_results || {})) { count++; if (t.status !== "Success") failed++; }
    if (r.workDir) fs.rmSync(r.workDir, { recursive: true, force: true });
    return { passed: !!j && r.code === 0 && failed === 0 && count > 0, count, log: r.stdout.slice(-4000) };
  };
  return { build, tests, cleanup: () => built && fs.rmSync(built.workDir, { recursive: true, force: true }) };
}
