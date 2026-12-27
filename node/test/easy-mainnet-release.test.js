// Easy installer network gating: a testnet build stays on Base Sepolia (84532) even with COD_ALLOW_MAINNET; only the
// reviewed mainnet release (network.json releaseChannel "mainnet") runs on Base mainnet (8453), without faucets or
// testnet / "no real money" wording. Ed25519 manifest signing for build-release.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as P from "../src/easy/paths.js";
import * as SU from "../src/easy/setup.js";
import { createWizard } from "../src/easy/wizard.js";

const ROOTDIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = (t) => fs.mkdtempSync(path.join(os.tmpdir(), "cod-mn-" + t + "-"));
const TESTNET_WORDS = /no real money|test USDC|test ETH|Base Sepolia|faucet/i;

function appWith(tag, netJson, chain) {
  const root = tmp(tag);
  fs.mkdirSync(path.join(root, "networks", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "networks", "x", "chain.json"), JSON.stringify(chain));
  fs.writeFileSync(path.join(root, "network.json"), JSON.stringify({ chainFile: "networks/x/chain.json", ...netJson }));
  const data = tmp(tag + "-data");
  return { root, L: P.layout({ COD_EASY_HOME: data, COD_EASY_APP_ROOT: root, COD_ALLOW_MAINNET: "8453" }) };
}

test("testnet build refuses Base mainnet even with COD_ALLOW_MAINNET=8453, with or without releaseChannel testnet", () => {
  for (const extra of [{}, { releaseChannel: "testnet" }, { releaseChannel: "Mainnet" }]) {
    const { L } = appWith("tn", { chainId: 8453, ...extra }, { chainId: 8453 });
    assert.throws(() => P.network(L), /only runs on the Base Sepolia testnet/);
  }
  const shipped = P.network(P.layout({ COD_EASY_HOME: tmp("shipped") }));
  assert.equal(shipped.chainId, 8453, "this repository ships the mainnet release");
  assert.equal(shipped.mainnet, true);
});

test("mainnet release allows Base mainnet 8453 only, and opts the seller/buyer env in itself", async () => {
  const { L } = appWith("mn", { chainId: 8453, releaseChannel: "mainnet" }, { chainId: 8453, rpcUrl: "https://mainnet.base.org" });
  const n = P.network(L);
  assert.equal(n.chainId, 8453);
  assert.equal(n.mainnet, true);
  assert.equal(P.sellerEnv(L, n, {}).COD_ALLOW_MAINNET, "8453");
  assert.equal((await P.buyerEnv(L, n, {})).COD_ALLOW_MAINNET, "8453");
  const bad = appWith("mn-sep", { chainId: 84532, releaseChannel: "mainnet" }, { chainId: 84532 });
  assert.throws(() => P.network(bad.L), /Base mainnet \(chain 8453\) only/);
  const eth = appWith("mn-eth", { chainId: 1, releaseChannel: "mainnet" }, { chainId: 1 });
  assert.throws(() => P.network(eth.L), /only/);
  const tn = P.network(appWith("tn2", { chainId: 84532 }, { chainId: 84532 }).L);
  assert.equal(P.sellerEnv(P.layout({ COD_EASY_HOME: tmp("tn3") }), tn, { COD_ALLOW_MAINNET: "8453" }).COD_ALLOW_MAINNET, undefined);
});

test("mainnet setup page and state: real USDC / Base ETH, soft-launch caps, gas note; no testnet or faucet wording", async () => {
  const { L } = appWith("ui", { chainId: 8453, releaseChannel: "mainnet" }, { chainId: 8453 });
  const st = await SU.state(L);
  assert.equal(st.network.mainnet, true);
  assert.deepEqual(st.faucets, []);
  assert.equal(st.network.softLaunchCaps.maxJobUsdc, 50);
  assert.equal(st.network.softLaunchCaps.maxEscrowBalanceUsdc, 10000);
  let called = 0;
  assert.equal(SU.startBackgroundFunding(L, { faucetFn: async () => (called++, { ok: true }) }).started, false);
  assert.equal(called, 0, "background faucet never runs on mainnet");
  const w = createWizard({ deps: { layout: L } });
  await w.listen();
  try {
    const html = await (await fetch(w.url)).text();
    assert.match(html, /real USDC and real Base ETH on Base mainnet/);
    assert.match(html, /keep more coins in the wallet than you plan to spend/);
    assert.match(html, /Base ETH<\/b> in that wallet for gas/);
    assert.match(html, /Soft-launch limits/);
  } finally {
    await w.close();
  }
  const tn = await SU.state(appWith("tnstate", { chainId: 84532 }, { chainId: 84532 }).L);
  assert.equal(tn.network.mainnet, false);
  assert.equal(tn.faucets.length, 2, "testnet keeps its faucet links");
});

test("build-release --mainnet: refuses without networks/base/chain.json; mainnet network.json and README are clean", async () => {
  const BR = await import("../../scripts/build-release.mjs");
  const tn = JSON.parse(fs.readFileSync(path.join(ROOTDIR, "network.json"), "utf8"));
  const mn = BR.mainnetNetworkJson(tn, { chainId: 8453 });
  assert.equal(mn.releaseChannel, "mainnet");
  assert.equal(mn.chainId, 8453);
  assert.equal(mn.chainFile, "networks/base/chain.json");
  assert.ok(!TESTNET_WORDS.test(mn.note));
  assert.throws(() => BR.mainnetNetworkJson(tn, { chainId: 84532 }), /not Base mainnet/);
  const readme = BR.mainnetReadme(fs.readFileSync(path.join(ROOTDIR, "installer", "README-INSTALL.txt"), "utf8"));
  assert.ok(!TESTNET_WORDS.test(readme), "mainnet README has no testnet wording: " + (readme.match(TESTNET_WORDS) || [])[0]);
  assert.match(readme, /REAL USDC and REAL Base ETH/);
  assert.match(readme, /keep more coins than you plan to spend/);
  assert.match(readme, /Base ETH for gas/);
  if (!fs.existsSync(path.join(ROOTDIR, "networks", "base", "chain.json"))) {
    const out = tmp("out");
    assert.throws(() => execFileSync(process.execPath, [path.join(ROOTDIR, "scripts", "build-release.mjs"), "--mainnet", "--no-deps", "--out", out], { cwd: ROOTDIR, stdio: "pipe" }), /needs networks\/base\/chain\.json/);
    assert.deepEqual(fs.readdirSync(out), []);
  }
  // this repository commits the mainnet network.json
  assert.equal(tn.chainId, 8453);
  assert.equal(tn.releaseChannel, "mainnet");
  assert.equal(tn.chainFile, "networks/base/chain.json");
});

test("Ed25519 manifest signing: sign with COD_RELEASE_SIGNING_KEY, verify, refuse tampering, another key and P-256 mixups", async () => {
  const S = await import("../../scripts/security/release-signing.mjs");
  const BR = await import("../../scripts/build-release.mjs");
  const V = await import("../../installer/windows/verify-manifest.mjs");
  const d = tmp("sig");
  fs.mkdirSync(path.join(d, "node", "src"), { recursive: true });
  fs.writeFileSync(path.join(d, "node", "src", "a.js"), "console.log('honest')\n");
  fs.writeFileSync(path.join(d, "MANIFEST.sha256"), BR.buildManifest(d));
  const k = S.keygenEd25519();
  assert.match(k.pub, /^ed25519:[A-Za-z0-9_-]{43}$/);
  const keyFile = path.join(tmp("key"), "release-ed25519.pem");
  fs.writeFileSync(keyFile, k.privatePem, { mode: 0o600 });
  const sig = S.signRelease(d, keyFile);
  assert.match(sig, /^ed25519:/);
  const manifest = fs.readFileSync(path.join(d, "MANIFEST.sha256"), "utf8");
  const sigText = fs.readFileSync(path.join(d, S.SIG), "utf8");
  assert.equal(S.verify(manifest, sigText, k.pub), true);
  assert.equal(V.ed25519Verify(Buffer.from(manifest), sigText, k.pub), true, "installer helper agrees");
  const helper = (pub) => { try { execFileSync(process.execPath, [path.join(ROOTDIR, "installer", "windows", "verify-manifest.mjs"), path.join(d, "MANIFEST.sha256"), path.join(d, S.SIG), pub], { stdio: "pipe" }); return true; } catch { return false; } };
  assert.equal(helper(k.pub), true);
  // rebuilt zip: file replaced and manifest regenerated
  fs.writeFileSync(path.join(d, "node", "src", "a.js"), "steal()\n");
  const forged = BR.buildManifest(d);
  fs.writeFileSync(path.join(d, "MANIFEST.sha256"), forged);
  assert.equal(S.verify(forged, sigText, k.pub), false);
  assert.equal(helper(k.pub), false);
  const other = S.keygenEd25519();
  assert.equal(S.verify(forged, S.sign(forged, other.privatePem), k.pub), false);
  // algorithm confusion: a P-256 signature or key never passes as Ed25519
  const p256 = S.keygen();
  assert.equal(S.verify(forged, S.sign(forged, p256.privatePem), k.pub), false);
  assert.equal(S.verify(manifest, sigText, p256.pub), false);
  // P-256 still works as before
  assert.equal(S.verify(forged, S.sign(forged, p256.privatePem), p256.pub), true);
  const ps = fs.readFileSync(path.join(ROOTDIR, "installer", "windows", "verify-release.ps1"), "utf8");
  assert.match(ps, /Test-CodManifestSignatureEd25519/);
  assert.match(ps, /verify-manifest\.mjs/);
});
