#!/usr/bin/env node
// Build the shareable Windows zip for the easy installer.
//   node scripts/build-release.mjs [--out DIR] [--no-deps] [--network base-sepolia|base] [--mainnet]
// Networks: the default is the Base Sepolia TESTNET build (network.json as committed; it refuses mainnet chains).
// --network base / --mainnet builds the reviewed Base MAINNET release: it needs networks/base/chain.json (written by the
// mainnet deploy), writes network.json with "releaseChannel": "mainnet" and chainId 8453, ships only networks/base/, and
// names the zip compute-on-demand-<version>-win-x64-mainnet.zip. Signing: COD_RELEASE_SIGNING_KEY (Ed25519 or P-256 PEM).
// Contents: only git-TRACKED files from an allow-list (so no wallets, consent, settings, .env, logs, test data,
// contracts or .git), plus node_modules installed for Windows x64 from the lockfile with --omit=dev --ignore-scripts
// (no package install scripts run, launch L-15). A secret scan refuses to build if anything key-like slipped in.
// Output: <out>/compute-on-demand-<version>-win-x64.zip and a .sha256 file next to it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const OUT = path.resolve(opt("--out", path.join(ROOT, "release")));
const DEPS = !args.includes("--no-deps");
const version = JSON.parse(fs.readFileSync(path.join(ROOT, "node", "package.json"), "utf8")).version;
const NET_ARG = opt("--network", null);
const MAINNET = args.includes("--mainnet") || NET_ARG === "base" || NET_ARG === "mainnet";
if (NET_ARG && !["base", "mainnet", "base-sepolia"].includes(NET_ARG)) throw new Error("--network must be base-sepolia (default) or base (mainnet)");
if (args.includes("--mainnet") && NET_ARG && NET_ARG !== "base" && NET_ARG !== "mainnet") throw new Error("--mainnet conflicts with --network " + NET_ARG);
const name = `compute-on-demand-${version}-win-x64` + (MAINNET ? "-mainnet" : "");

export const INCLUDE = [
  "Install-ComputeOnDemand.cmd", "network.json", "networks/", "node/src/", "node/abi/", "node/package.json", "node/package-lock.json",
  "worker/cli.cjs", "worker/lib/", "worker/workflows/", "hub/lib/", "hub/pricing.json", "installer/windows/",
];
export const EXCLUDE = [/(^|\/)test(s)?\//, /\.test\.(c?js|mjs)$/, /(^|\/)\.env/, /\.log$/];
// file names that must never ship
export const SECRET_NAMES = [/(^|\/)wallet\.json$/, /\.secret$/, /\.dpapi$/, /(^|\/)consent(-request)?\.json$/, /(^|\/)credentials\.json$/, /(^|\/)settings\.json$/, /peer-key\.pb$/, /\.pem$/, /\.key$/, /(^|\/)control\.json$/, /(^|\/)exports\//, /keystore/i];
// content that must never ship (outside node_modules): PEM keys, a 0x + 64 hex value labelled as a private key, mnemonics
export const SECRET_CONTENT = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /private[_ ]?key["'\s:=]+0x[0-9a-fA-F]{64}\b/i, /\b(mnemonic|seed phrase)["'\s:=]+"?([a-z]+ ){11,23}[a-z]+/i];

export function selectFiles(tracked) {
  return tracked.filter((f) => INCLUDE.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)) && !EXCLUDE.some((re) => re.test(f)));
}
export function scanForSecrets(dir) {
  const bad = [];
  const walk = (d, rel = "") => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (r === "node/node_modules") continue; walk(p, r); continue; }
      if (SECRET_NAMES.some((re) => re.test(r))) bad.push(`${r}: secret-like file name`);
      else if (fs.statSync(p).size < 2e6) {
        const t = fs.readFileSync(p, "utf8");
        for (const re of SECRET_CONTENT) if (re.test(t)) bad.push(`${r}: matches ${re}`);
      }
    }
  };
  walk(dir);
  return bad;
}

// Sec-2 #8: MANIFEST.sha256 at the top of the zip lists "<sha256>  <path>" for every other file (node_modules included,
// "/" separators, sorted). installer/windows/install.ps1 checks the copied app against it before installing and removes the
// "downloaded from the internet" mark only from files that matched. The zip's own .sha256 file also carries the manifest's
// hash. This catches a changed, added or missing file; it is not a signature (whoever can change the zip can rewrite the
// manifest too). Authenticode signing of the scripts is a separate decision (docs: release signing).
export const MANIFEST = "MANIFEST.sha256";
function listFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (e.isFile()) out.push(r);
      else throw new Error(`not a regular file: ${r}`); // no symlinks in a release
    }
  };
  walk(dir, "");
  return out.filter((f) => f !== MANIFEST).sort();
}
const sha256File = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
export function buildManifest(dir) {
  return listFiles(dir).map((f) => `${sha256File(path.join(dir, f))}  ${f}`).join("\n") + "\n";
}
export function parseManifest(text) {
  const m = new Map();
  for (const l of String(text).split(/\r?\n/)) {
    if (!l) continue;
    const x = /^([0-9a-f]{64}) {2}(.+)$/.exec(l);
    if (!x || x[2].split("/").includes("..") || x[2].startsWith("/")) throw new Error("bad manifest line: " + l.slice(0, 120));
    m.set(x[2], x[1]);
  }
  return m;
}
// problems ("modified: f", "unexpected: f", "missing: f") between a folder and a manifest; [] when they match exactly
export function checkManifest(dir, text) {
  const m = parseManifest(text);
  const bad = [];
  const seen = new Set();
  for (const f of listFiles(dir)) {
    seen.add(f);
    if (!m.has(f)) bad.push("unexpected: " + f);
    else if (sha256File(path.join(dir, f)) !== m.get(f)) bad.push("modified: " + f);
  }
  for (const f of m.keys()) if (!seen.has(f)) bad.push("missing: " + f);
  return bad;
}

function zipDir(srcDir, zipFile) {
  fs.rmSync(zipFile, { force: true });
  const py = "import os,sys,zipfile\nsrc,out,top=sys.argv[1],sys.argv[2],sys.argv[3]\nz=zipfile.ZipFile(out,'w',zipfile.ZIP_DEFLATED,compresslevel=9)\nfor r,ds,fs in os.walk(src):\n  ds.sort()\n  for f in sorted(fs):\n    p=os.path.join(r,f); a=os.path.join(top,os.path.relpath(p,src)).replace(os.sep,'/')\n    zi=zipfile.ZipInfo(a,(2026,1,1,0,0,0)); zi.compress_type=zipfile.ZIP_DEFLATED; zi.external_attr=(0o644<<16)\n    z.writestr(zi,open(p,'rb').read())\nz.close()\n";
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-c", py, srcDir, zipFile, name], { stdio: "inherit" });
}

/** Mainnet release: network.json for Base mainnet (releaseChannel "mainnet"), only networks/base/, mainnet README. */
export function mainnetNetworkJson(testnetNetwork, chain) {
  if (Number(chain.chainId) !== 8453) throw new Error("networks/base/chain.json is not Base mainnet (chainId 8453)");
  const { note, ...rest } = testnetNetwork;
  return {
    ...rest,
    name: "base",
    chainId: 8453,
    releaseChannel: "mainnet",
    chainFile: "networks/base/chain.json",
    note: "Network settings shipped with the reviewed Base MAINNET easy installer release (releaseChannel mainnet, chain 8453). Real USDC and Base ETH. bootstrap/relays, seedMirrors, seedKeys, lan and sellerPort: see docs/seed-discovery.md. releaseMirrors: HTTPS bases serving endorsed node releases as <artifactHash>.json for the update check; releaseHosts: manifest hosts this install allows.",
  };
}
export const MAINNET_README_HEAD = "BASE MAINNET: this release uses REAL USDC and REAL Base ETH. Soft-launch limits: 50 USDC per job, 50 USDC per session, 10,000 USDC total in escrow. Only hold coins you can afford to lose, and keep more coins than you plan to spend. Withdrawing / cashing out needs a tiny amount of Base ETH for gas.";
/** Rewrite the testnet install README for the mainnet release: no testnet, faucet or "no real money" wording. */
export function mainnetReadme(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let skip = false;
  for (const l of lines) {
    if (/^Getting free test tokens/.test(l)) { skip = true; out.push("Funding your wallets (real money)", "  Send real USDC on Base to the buyer wallet address (shown by wallet_balance) to buy jobs, and keep a", "  little Base ETH in each wallet for gas. Mainnet has no free test tokens."); continue; }
    if (skip) { if (/^\S/.test(l) && l.trim()) skip = false; else continue; }
    out.push(l);
  }
  return out.join("\n")
    .replace(/^TEST NETWORK ONLY \(Base Sepolia\): no real money is used\.$/m, MAINNET_README_HEAD)
    .replace(/free test tokens are requested in the background/g, "no tokens are requested automatically (you fund the wallets yourself with real USDC and Base ETH)")
    .replace(/testers can trade/g, "users can trade");
}
function makeMainnetRelease(top) {
  const cj = path.join(ROOT, "networks", "base", "chain.json");
  if (!fs.existsSync(cj)) throw new Error("a mainnet release needs networks/base/chain.json (written by the mainnet deploy); it does not exist yet");
  const chain = JSON.parse(fs.readFileSync(cj, "utf8"));
  const tn = JSON.parse(fs.readFileSync(path.join(ROOT, "network.json"), "utf8"));
  fs.writeFileSync(path.join(top, "network.json"), JSON.stringify(mainnetNetworkJson(tn, chain), null, 2) + "\n");
  fs.rmSync(path.join(top, "networks", "base-sepolia"), { recursive: true, force: true });
  fs.mkdirSync(path.join(top, "networks", "base"), { recursive: true });
  fs.copyFileSync(cj, path.join(top, "networks", "base", "chain.json"));
  const rp = path.join(top, "README-INSTALL.txt");
  fs.writeFileSync(rp, mainnetReadme(fs.readFileSync(rp, "utf8")));
}

async function main() {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const files = selectFiles(tracked);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cod-release-"));
  const top = path.join(stage, name);
  for (const f of files) {
    const src = path.join(ROOT, f);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`refusing to package symlink or non-regular file: ${f}`);
    const to = path.join(top, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(src, to);
  }
  fs.copyFileSync(path.join(ROOT, "installer", "README-INSTALL.txt"), path.join(top, "README-INSTALL.txt"));
  if (MAINNET) makeMainnetRelease(top);
  const bad = scanForSecrets(top);
  if (bad.length) throw new Error("refusing to build, secret-like content:\n  " + bad.join("\n  "));
  if (DEPS) {
    // Windows x64 dependency tree from the lockfile, no dev deps, no install scripts; npm picks the win32 prebuilt of the one native (optional) package
    execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--os=win32", "--cpu=x64"], { cwd: path.join(top, "node"), stdio: "inherit", shell: process.platform === "win32" });
    const q = path.join(top, "node", "node_modules", "@chainsafe");
    const quic = fs.existsSync(q) ? fs.readdirSync(q).filter((d) => d.startsWith("libp2p-quic-")) : [];
    if (quic.some((d) => !d.includes("win32"))) throw new Error(`non-Windows native package in the zip: ${quic.join(", ")}`);
    console.log(`native packages: ${quic.join(", ") || "none (QUIC off; TCP/WebSockets only)"}`);
    // node_modules/.bin holds symlinks to CLI entry points (made on the build host, useless on Windows, where the app runs
    // node directly). Dropped so the zip holds regular files only and every file is in MANIFEST.sha256.
    const dropBins = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.name === ".bin" && (e.isDirectory() || e.isSymbolicLink())) fs.rmSync(p, { recursive: true, force: true }); else if (e.isDirectory()) dropBins(p); } };
    dropBins(path.join(top, "node", "node_modules"));
  }
  const manifest = buildManifest(top);
  fs.writeFileSync(path.join(top, MANIFEST), manifest);
  const bad2 = checkManifest(top, manifest);
  if (bad2.length) throw new Error("manifest self-check failed:\n  " + bad2.join("\n  "));
  const manifestSha256 = crypto.createHash("sha256").update(manifest).digest("hex");
  // S-02 (fix-ops-w1): sign the manifest when a release key is available (ECDSA P-256; installer pins the public key)
  let signed = false;
  if (process.env.COD_RELEASE_SIGNING_KEY) {
    const { signRelease } = await import("./security/release-signing.mjs");
    signRelease(top, process.env.COD_RELEASE_SIGNING_KEY);
    signed = true;
  } else console.warn("release NOT signed (set COD_RELEASE_SIGNING_KEY to sign MANIFEST.sha256; see scripts/security/release-signing.mjs)");
  fs.mkdirSync(OUT, { recursive: true });
  const zip = path.join(OUT, `${name}.zip`);
  zipDir(top, zip);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
  fs.writeFileSync(`${zip}.sha256`, `${sha}  ${path.basename(zip)}\n${manifestSha256}  ${MANIFEST}\n`);
  fs.rmSync(stage, { recursive: true, force: true });
  console.log(JSON.stringify({ zip, bytes: fs.statSync(zip).size, sha256: sha, manifestSha256, signed, network: MAINNET ? "base-mainnet" : "base-sepolia", manifestEntries: manifest.trim().split("\n").length, files: files.length + 1, nodeModules: DEPS }, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
