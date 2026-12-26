// Security review round 2 (Dec 2026): regression tests for the node-side findings.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode } from "../src/provider.js";
import { tools } from "../src/mcp.js";
import { C, OPS } from "../src/shared.js";
import { units } from "../src/chain.js";

async function stubProvider({ minStake = 0n, curStake = 0n, dailyCap = 5 } = {}) {
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "cod-sec2-stake-"));
  const env = { ...process.env, COD_WORKER_HOME: path.join(STATE, "worker") };
  C.write("config.json", { ...C.defaultConfig(), name: "p", nvidiaSmi: "/nonexistent" }, env);
  OPS.approve(env, { ownerName: "T", passphrase: "owner-pass", limits: { allowedJobTypes: ["llm_chat"] } });
  const wallet = new AgentWallet({ home: path.join(STATE, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024", COD_WORKER_HOME: env.COD_WORKER_HOME } });
  await wallet.create({ ownerSecretHash: C.read("consent.json", null, env).ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: dailyCap, maxJobUsd: 1, allowanceCapUsd: 10 } });
  const calls = [];
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, {
    name: "p", log: () => {}, address: "0x0000000000000000000000000000000000000001", wallet, workerEnv: env,
    capsNow: { config: C.defaultConfig(), backends: {}, models: [] },
    p2p: { peerId: "12D3KooWtest", node: { peerId: { toMultihash: () => ({ bytes: new Uint8Array([0, 36, 1, 2, 3]) }) } } },
    c: { registry: { getProvider: async () => ({ registeredAt: 0n, active: false, peerId: "0x", stake: curStake, capsMask: 0, meta: "" }), minStake: async () => minStake } },
    gas: { register: async (pid, meta, add) => { calls.push(add); return { hash: "0xabc", relayed: true }; }, gasless: async () => true },
    checkClock: async () => {},
  });
  return { p, calls, wallet, STATE };
}

test("sec2 #1: an agent cannot add a stake deposit without the owner passphrase", async () => {
  const { p, calls } = await stubProvider();
  await assert.rejects(p.registerOnChain(50), (e) => e.code === "owner_approval_required");
  assert.deepEqual(calls, [], "nothing was sent to the registry");
  await assert.rejects(p.registerOnChain(50, { ownerPassphrase: "wrong" }), (e) => e.code === "owner_approval_required");
  assert.deepEqual(calls, []);
});

test("sec2 #1: with the owner passphrase the stake goes through and counts against today's spend", async () => {
  const { p, calls, wallet } = await stubProvider();
  await p.registerOnChain(3, { ownerPassphrase: "owner-pass" });
  assert.deepEqual(calls, [units(3)]);
  assert.equal(wallet.policy().spent.usd, 3);
});

test("sec2 #1: no stake asked (default 0) registers with no passphrase; a protocol minimum must fit the daily cap", async () => {
  const a = await stubProvider();
  await a.p.registerOnChain(0);
  assert.deepEqual(a.calls, [0n]);
  const b = await stubProvider({ minStake: units(2), dailyCap: 5 });
  await b.p.registerOnChain(0);
  assert.deepEqual(b.calls, [units(2)]);
  assert.equal(b.wallet.policy().spent.usd, 2);
  const c = await stubProvider({ minStake: units(8), dailyCap: 5 });
  await assert.rejects(c.p.registerOnChain(0), (e) => e.code === "spend_cap");
  assert.deepEqual(c.calls, []);
});

test("sec2 #1: a failed registration gives the counted stake back", async () => {
  const { p, wallet } = await stubProvider();
  p.gas.register = async () => { throw new Error("relayer down"); };
  await assert.rejects(p.registerOnChain(3, { ownerPassphrase: "owner-pass" }), /relayer down/);
  assert.equal(wallet.policy().spent.usd, 0);
});

test("sec2 #1: start_earning / worker_start pass the owner passphrase through and say a deposit needs it", async () => {
  const seen = [];
  const rt = { provider: async (o) => { seen.push(["w", o]); return { address: "0x1", p2p: { peerId: "x" }, capKeys: [] }; }, startEarning: async (o) => { seen.push(["s", o]); return {}; } };
  const list = tools(rt);
  const ws = list.find((t) => t.name === "worker_start");
  const se = list.find((t) => t.name === "start_earning");
  assert.ok(ws.inputSchema.properties.owner_passphrase && se.inputSchema.properties.owner_passphrase);
  assert.match(ws.description, /passphrase/i);
  await ws.run({ stake_usd: 5, owner_passphrase: "pp" });
  await se.run({ stake_usd: 5, owner_passphrase: "pp" });
  assert.equal(seen[0][1].ownerPassphrase, "pp");
  assert.equal(seen[1][1].ownerPassphrase, "pp");
});

// ---------------------------------------------------------------- H3 (t245u): the text judge must not pass filler
import { judge } from "../src/verify.js";
const SKY = { messages: [{ role: "user", content: "Explain why the sky is blue." }], temperature: 0 };
const REAL = "The sky looks blue because of Rayleigh scattering. Sunlight contains all visible wavelengths, and when it enters the atmosphere it hits nitrogen and oxygen molecules that are much smaller than the wavelength of light. These molecules scatter shorter wavelengths far more strongly than longer ones (scattering goes as one over the wavelength to the fourth power), so blue light is redirected across the whole sky while red and yellow light mostly pass straight through. Violet is scattered even more, but sunlight has less violet and our eyes are less sensitive to it, so we see blue.";
const mine = { type: "text", text: REAL };
const J = (text, args = SKY) => judge("llm_chat", args, { type: "text", text }, mine);
test("H3: filler, unrelated text, a prompt echo and a truncated answer are not a text match at temperature 0", () => {
  // trigram cosine 0.50 against REAL with the old judge (passed at temperature 0)
  const filler = "This is an important question. The answer involves several factors that work together, and these are often more complex than they first appear. When we look at the different parts, we see that each one contributes in its own way, and some of them are stronger than others. Overall, the result is that what we see is shaped by all of these things acting at once, which is why the answer is not always simple and the explanation can vary.";
  const unrelated = "To bake a simple loaf of bread, mix flour, water, salt and yeast, knead the dough for ten minutes, let it rise until doubled, shape it, let it rise again and bake it in a hot oven until the crust is deep brown and the loaf sounds hollow when tapped underneath.";
  const echo = "Explain why the sky is blue. Explain why the sky is blue. Explain why the sky is blue. Explain why the sky is blue. Explain why the sky is blue. Explain why the sky is blue.";
  const truncated = REAL.slice(0, 120);
  for (const [name, text] of Object.entries({ filler, unrelated, echo, truncated })) assert.equal(J(text).providerCorrect, false, name + " must not pass: " + J(text).detail);
});
test("H3: the same answer and a correct paraphrase pass at temperature 0", () => {
  assert.equal(J(REAL).providerCorrect, true, J(REAL).detail);
  const para = "It is blue because of Rayleigh scattering. Sunlight has every visible wavelength; in the atmosphere it meets nitrogen and oxygen molecules far smaller than the light's wavelength. Such molecules scatter the shorter wavelengths much more strongly than the longer ones (in proportion to one over the wavelength to the fourth power), so blue light gets spread over the entire sky, while red and yellow light largely travel straight on. Violet scatters more still, but sunlight carries less violet and our eyes are less sensitive to it, which is why we see blue.";
  assert.equal(J(para).providerCorrect, true, J(para).detail);
  assert.equal(judge("llm_chat", {}, { type: "text", text: "Paris." }, { type: "text", text: "Paris" }).providerCorrect, true, "short exact answer");
  assert.equal(judge("llm_chat", {}, { type: "text", text: "London." }, { type: "text", text: "Paris" }).providerCorrect, false, "short wrong answer");
});
test("H3: with temperature > 0 no text match is claimed (marked not verifiable)", () => {
  const sampled = { ...SKY, temperature: 0.7 };
  const v = J("To bake a simple loaf of bread, mix flour, water, salt and yeast and bake it.", sampled);
  assert.equal(v.verifiable, false);
  assert.equal(v.method, "not-verifiable");
  assert.notEqual(v.method, "trigram-cosine");
});

// ---------------------------------------------------------------- H4 (t245u): wallet owner actions share the PC-wide lockout
test("H4: guesses through enable_hosting lock export_key, payout, caps and stake (same passphrase); a wallet's own record is tamper-evident", async () => {
  const { p, wallet } = await stubProvider();
  const H = (await import("../src/shared.js")).H;
  for (let i = 0; i < 6; i++) { try { H.enableLocal(p.workerEnv, { passphrase: "wrong-guess-" + i, hosting: { enabled: true } }); } catch {} }
  const locked = (e) => e.code === "owner_locked";
  await assert.rejects(async () => wallet.setPayoutAddress("0x00000000000000000000000000000000DA77E401", "owner-pass"), locked, "payout");
  await assert.rejects(async () => wallet.exportKey("owner-pass"), locked, "export_key");
  assert.throws(() => wallet.setCaps({ maxJobUsd: 50 }, "owner-pass"), locked, "caps");
  await assert.rejects(p.registerOnChain(3, { ownerPassphrase: "owner-pass" }), locked, "stake");
  // a wallet with its own passphrase: 5 wrong -> locked; editing the record in wallet-policy.json locks too
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "cod-sec2-w-"));
  const w2 = new AgentWallet({ home: STATE, env: { COD_KEYSTORE_SCRYPT_N: "1024", COD_WORKER_HOME: path.join(STATE, "none") } });
  await w2.create({ ownerPassphrase: "buyer-pass-123", payoutAddress: "0x00000000000000000000000000000000DA77E400" });
  for (let i = 0; i < 2; i++) { try { w2.setCaps({ maxJobUsd: 50 }, "wrong-" + i); } catch {} }
  const f = path.join(STATE, "wallet-policy.json");
  const pol = JSON.parse(fs.readFileSync(f, "utf8"));
  pol.ownerGuard.fails = [];
  fs.writeFileSync(f, JSON.stringify(pol));
  assert.throws(() => w2.setCaps({ maxJobUsd: 50 }, "buyer-pass-123"), locked, "an edited lockout record locks");
});
