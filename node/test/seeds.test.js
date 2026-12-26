// Seed discovery units: signed lists (verify / reject), merge + dedupe, private-address filtering, rate limits, on-chain meta,
// seed book, the /cod/seeds handler's address-class rules, and the export a starter publishes.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import * as S from "../src/seeds.js";
import { onchainSeedToken } from "../src/provider.js";

const ids = await Promise.all(Array.from({ length: 8 }, async () => peerIdFromPrivateKey(await generateKeyPair("Ed25519")).toString()));
const [A, B, C, D, E, F, G, H] = ids;
const DAY = 86400e3;
const now = Date.now();
const doc = (over = {}) => ({ v: 1, network: "base-sepolia", chainId: 84532, seq: 5, issuedAt: now - 1000, expiresAt: now + 7 * DAY, seeds: [{ addrs: [`/ip4/34.120.0.10/tcp/4001/p2p/${A}`] }, { addrs: [`/dns4/seed.example.org/tcp/443/wss/p2p/${B}`] }], ...over });

test("signed seed list: a valid list verifies; tampering, untrusted keys, wrong chain, expiry and rollback are rejected", () => {
  const k = S.generateSeedKey(), other = S.generateSeedKey();
  const keys = [k.publicKey];
  const signed = S.signSeedList(doc(), k.privateKeyPem);
  const ok = S.verifySeedList(signed, { keys, chainId: 84532, network: "base-sepolia", now });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(ok.seeds.map((s) => s.peerId), [A, B]);
  // a hijacked mirror adds its own peer: signature no longer matches
  const injected = { ...signed, seeds: [...signed.seeds, { addrs: [`/ip4/6.6.6.6/tcp/4001/p2p/${C}`] }] };
  assert.equal(S.verifySeedList(injected, { keys, now }).reason, "bad signature");
  assert.equal(S.verifySeedList({ ...signed, seq: 6 }, { keys, now }).reason, "bad signature", "seq is covered by the signature");
  // re-signed by an attacker key
  assert.equal(S.verifySeedList(S.signSeedList(doc(), other.privateKeyPem), { keys, now }).reason, "signed by an untrusted key");
  // claiming a trusted keyId with a foreign signature
  assert.equal(S.verifySeedList({ ...S.signSeedList(doc(), other.privateKeyPem), keyId: k.publicKey }, { keys, now }).reason, "bad signature");
  const { sig, ...unsigned } = signed;
  assert.equal(S.verifySeedList(unsigned, { keys, now }).reason, "unsigned");
  assert.match(S.verifySeedList(S.signSeedList(doc({ chainId: 8453 }), k.privateKeyPem), { keys, chainId: 84532, now }).reason, /wrong chain/);
  assert.match(S.verifySeedList(S.signSeedList(doc({ chainId: undefined }), k.privateKeyPem), { keys, chainId: 84532, now }).reason, /wrong chain/, "a list without a chain id is refused by a node on a chain");
  assert.match(S.verifySeedList(S.signSeedList(doc({ network: "other" }), k.privateKeyPem), { keys, network: "base-sepolia", now }).reason, /wrong network/);
  assert.equal(S.verifySeedList(S.signSeedList(doc({ expiresAt: now - 1 }), k.privateKeyPem), { keys, now }).reason, "expired");
  assert.equal(S.verifySeedList(S.signSeedList(doc({ issuedAt: now + 3600e3, expiresAt: now + 2 * DAY }), k.privateKeyPem), { keys, now }).reason, "issued in the future");
  assert.equal(S.verifySeedList(S.signSeedList(doc({ expiresAt: now + 40 * DAY }), k.privateKeyPem), { keys, now }).reason, "lifetime above 31 days");
  assert.match(S.verifySeedList(signed, { keys, now, minSeq: 6 }).reason, /older than the list already seen/);
  assert.equal(S.verifySeedList(S.signSeedList(doc({ v: 2 }), k.privateKeyPem), { keys, now }).reason, "unsupported version");
  assert.equal(S.verifySeedList(null, { keys }).ok, false);
  assert.equal(S.verifySeedList({ ...signed, sig: "!!" }, { keys, now }).ok, false);
  assert.throws(() => S.parseSeedKey("ed25519:short"));
  assert.throws(() => S.parseSeedKey("rsa:" + "A".repeat(43)));
});

test("signed list: LAN / loopback / relayed / malformed seeds inside a validly signed list are dropped", () => {
  const k = S.generateSeedKey();
  const bad = [`/ip4/192.168.1.5/tcp/4001/p2p/${C}`, `/ip4/127.0.0.1/tcp/4001/p2p/${C}`, `/ip4/34.1.1.1/tcp/4001/p2p/${C}/p2p-circuit`, `/ip4/34.1.1.1/tcp/4001`, `/ip4/34.1.1.1/tcp/4001/p2p/notapeerid`, `/dns4/localhost/tcp/1/p2p/${C}`, `/ip6/fd00::1/tcp/1/p2p/${C}`, `/ip6/::1/tcp/1/p2p/${C}`, `/ip4/100.64.0.1/tcp/1/p2p/${C}`, `/ip4/10.0.0.1/tcp/1/p2p/${C}`];
  const v = S.verifySeedList(S.signSeedList(doc({ seeds: [...bad.map((a) => ({ addrs: [a] })), { addrs: [`/ip4/34.120.0.20/tcp/4001/p2p/${D}`] }] }), k.privateKeyPem), { keys: [k.publicKey], now });
  assert.equal(v.ok, true);
  assert.deepEqual(v.seeds, [{ peerId: D, addrs: [`/ip4/34.120.0.20/tcp/4001/p2p/${D}`] }]);
});

test("address classes and private-address filtering", () => {
  const cls = (a) => S.addrClass(a);
  assert.equal(cls("/ip4/34.120.0.10/tcp/4001"), "public");
  assert.equal(cls("/ip4/192.168.1.10/tcp/4001"), "lan");
  assert.equal(cls("/ip4/172.20.0.1/tcp/4001"), "lan");
  assert.equal(cls("/ip4/100.100.1.1/tcp/4001"), "lan", "CGNAT");
  assert.equal(cls("/ip4/127.0.0.1/tcp/4001"), "local");
  assert.equal(cls("/ip4/169.254.1.1/tcp/4001"), "local");
  assert.equal(cls("/ip6/2a01:4f8::1/tcp/4001"), "public");
  assert.equal(cls("/ip6/fe80::1/tcp/4001"), "local");
  assert.equal(cls("/ip6/fd12::1/tcp/4001"), "lan");
  assert.equal(cls("/dns4/seed.example.org/tcp/443/wss"), "public");
  assert.equal(cls("/dns4/mypc.local/tcp/4001"), "lan");
  assert.equal(cls("/dns4/localhost/tcp/4001"), "local");
  assert.equal(cls(`/ip4/34.1.1.1/tcp/1/p2p/${A}/p2p-circuit`), null);
  // what may travel over which connection
  assert.deepEqual([...S.allowedClasses({ lan: false, connClass: "local" })], ["public"], "internet networks: public only, always");
  assert.deepEqual([...S.allowedClasses({ lan: true, connClass: "public" })], ["public"], "LAN network, requester on the internet: no LAN addresses");
  assert.deepEqual([...S.allowedClasses({ lan: true, connClass: "lan" })], ["public", "lan"]);
  assert.deepEqual([...S.allowedClasses({ lan: true, connClass: "local" })], ["public", "lan", "local"]);
  assert.equal(S.connClassOf({ remoteAddr: "/ip4/192.168.1.4/tcp/5555" }), "lan");
  assert.equal(S.connClassOf({ remoteAddr: "/ip4/127.0.0.1/tcp/5555" }), "local");
  assert.equal(S.connClassOf({ remoteAddr: "/ip4/127.0.0.1/tcp/5555", limits: {} }), "public", "relayed counts as internet");
  // normalize
  assert.equal(S.normalizeSeedAddr("/ip4/34.1.2.3/tcp/4001", { peerId: A }), `/ip4/34.1.2.3/tcp/4001/p2p/${A}`);
  assert.equal(S.normalizeSeedAddr(`/ip4/34.1.2.3/tcp/4001/p2p/${B}`, { peerId: A }), null, "peer id must match");
  assert.equal(S.normalizeSeedAddr(`/ip4/34.1.2.3/udp/4001/quic-v1/p2p/${A}`), `/ip4/34.1.2.3/udp/4001/quic-v1/p2p/${A}`);
  assert.equal(S.normalizeSeedAddr(`/ip4/34.1.2.3/tcp/4001/p2p/${A}` + "x".repeat(300)), null);
  assert.equal(S.normalizeSeedAddr(`/ip4/34.1.2.3/tcp/22/http/p2p/${A}`), null, "unknown transport");
  const many = S.sanitizeSeeds([{ addrs: Array.from({ length: 10 }, (_, i) => `/ip4/34.1.2.${i}/tcp/4001/p2p/${A}`) }]);
  assert.equal(many[0].addrs.length, S.MAX_ADDRS_PER_SEED, "addresses per seed are capped");
  assert.equal(S.sanitizeSeeds(ids.map((id, i) => ({ addrs: [`/ip4/34.2.${i}.1/tcp/1/p2p/${id}`] })), { max: 3 }).length, 3);
  assert.deepEqual(S.sanitizeSeeds([{ addrs: [`/ip4/34.2.0.1/tcp/1/p2p/${A}`] }], { exclude: [A] }), []);
});

test("mergeSeeds: dedupe by peer id in priority order, union addresses, at most 2 seeds per /24", () => {
  const l1 = [{ peerId: A, addrs: [`/ip4/34.120.0.10/tcp/4001/p2p/${A}`], source: "onchain" }];
  const l2 = [
    { peerId: A, addrs: [`/ip4/34.120.0.10/udp/4001/quic-v1/p2p/${A}`], source: "signed" },
    { peerId: B, addrs: [`/ip4/34.120.0.11/tcp/4001/p2p/${B}`], source: "signed" },
    { peerId: C, addrs: [`/ip4/34.120.0.12/tcp/4001/p2p/${C}`], source: "signed" }, // third in the same /24
    { peerId: D, addrs: [`/ip4/51.1.1.1/tcp/4001/p2p/${D}`], source: "signed" },
  ];
  const m = S.mergeSeeds([l1, l2]);
  assert.deepEqual(m.map((s) => s.peerId), [A, B, D]);
  assert.equal(m[0].source, "onchain", "higher-priority source kept");
  assert.equal(m[0].addrs.length, 2, "addresses unioned");
  assert.equal(S.mergeSeeds([l2], { max: 1 }).length, 1);
});

test("rate limiter: burst then refill; keys bounded", () => {
  let t = 0;
  const r = new S.RateLimiter({ burst: 2, perMs: 1000, maxKeys: 3, now: () => t });
  assert.deepEqual([r.take("p"), r.take("p"), r.take("p")], [true, true, false]);
  t = 500; assert.equal(r.take("p"), false);
  t = 1000; assert.equal(r.take("p"), true);
  for (const k of ["a", "b", "c", "d"]) r.take(k);
  assert.ok(r.b.size <= 3);
});

test("mirrors: https only, size cap, newest valid list wins, a tampered mirror is ignored", async () => {
  assert.ok(S.mirrorAllowed("https://seeds.example.org/list.json"));
  assert.ok(!S.mirrorAllowed("http://seeds.example.org/list.json"));
  assert.ok(S.mirrorAllowed("http://127.0.0.1:8080/l.json"));
  assert.ok(S.mirrorAllowed("http://10.0.0.1/l.json", { allowHttp: true }));
  assert.ok(!S.mirrorAllowed("https://user:pw@x.org/l.json"));
  assert.ok(!S.mirrorAllowed("file:///etc/passwd"));
  const k = S.generateSeedKey();
  const v5 = S.signSeedList(doc({ seq: 5 }), k.privateKeyPem), v9 = S.signSeedList(doc({ seq: 9, seeds: [{ addrs: [`/ip4/51.2.2.2/tcp/4001/p2p/${E}`] }] }), k.privateKeyPem);
  const evil = { ...v9, seq: 99, seeds: [{ addrs: [`/ip4/6.6.6.6/tcp/4001/p2p/${F}`] }] };
  const body = { "https://m1/l": v5, "https://m2/l": v9, "https://m3/l": evil, "https://big/l": "x".repeat(70 * 1024) };
  const fetchImpl = async (url) => {
    if (!(url in body)) return { ok: false, status: 404 };
    const text = typeof body[url] === "string" ? body[url] : JSON.stringify(body[url]);
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => text };
  };
  const r = await S.fetchSignedSeeds(Object.keys(body).concat("https://gone/l"), { keys: [k.publicKey], chainId: 84532, fetchImpl, now });
  assert.equal(r.seq, 9);
  assert.equal(r.from, "https://m2/l");
  assert.deepEqual(r.seeds.map((s) => s.peerId), [E]);
  assert.ok(r.errors.some((e) => /m3.*bad signature/.test(e)), r.errors.join("|"));
  assert.ok(r.errors.some((e) => /big.*too large/.test(e)));
  assert.ok(r.errors.some((e) => /gone.*404/.test(e)));
  await assert.rejects(S.fetchSeedList("http://seeds.example.org/x", { fetchImpl }), /https only/);
  const none = await S.fetchSignedSeeds(["https://m2/l"], { keys: [k.publicKey], minSeq: 10, fetchImpl, now });
  assert.deepEqual(none.seeds, [], "rollback refused");
});

test("on-chain seeds: meta token, peer id must match the registered one, inactive skipped, staked first", async () => {
  const { peerIdFromString } = await import("@libp2p/peer-id");
  const bytes = (id) => "0x" + Buffer.from(peerIdFromString(id).toMultihash().bytes).toString("hex");
  assert.equal(S.peerIdFromOnchainBytes(bytes(A)), A);
  assert.equal(S.seedMetaToken("/ip4/34.5.5.5/tcp/4001", A), `seed=/ip4/34.5.5.5/tcp/4001/p2p/${A}`);
  assert.equal(S.seedMetaToken("/ip4/192.168.1.2/tcp/4001", A), null, "never a LAN address on-chain");
  assert.deepEqual(S.parseSeedMeta(`seed=/ip4/34.5.5.5/tcp/4001/p2p/${A};/cod/llm;seed=/ip4/34.5.5.6/tcp/4001/p2p/${B}`, A), [`/ip4/34.5.5.5/tcp/4001/p2p/${A}`]);
  const regs = [
    { w: "0x1", peerId: bytes(A), meta: `seed=/ip4/34.5.5.5/tcp/4001/p2p/${A};/cod/llm`, active: true, stake: 0n },
    { w: "0x2", peerId: bytes(B), meta: `seed=/ip4/34.6.6.6/tcp/4001/p2p/${C}`, active: true, stake: 5n }, // someone else's peer id
    { w: "0x3", peerId: bytes(D), meta: `seed=/ip4/34.7.7.7/tcp/4001/p2p/${D}`, active: false, stake: 9n },
    { w: "0x4", peerId: bytes(E), meta: `/cod/llm;seed=/ip4/34.8.8.8/tcp/4001/p2p/${E}`, active: true, stake: 3n },
    { w: "0x5", peerId: bytes(F), meta: `seed=/ip4/10.0.0.1/tcp/4001/p2p/${F}`, active: true, stake: 3n },
  ];
  const registry = { providerCount: async () => BigInt(regs.length), providerList: async (i) => regs[Number(i)].w, getProvider: async (w) => regs.find((r) => r.w === w) };
  const got = await S.readOnchainSeeds(registry);
  assert.deepEqual(got.map((s) => s.peerId), [E, A], "staked first; mismatched id, inactive and LAN entries dropped");
  assert.equal(got[0].source, "onchain");
  // writing a token is opt-in and needs an owner-announced public address
  const p2p = { peerId: A, opts: { announce: ["/ip4/34.9.9.9/tcp/4001"] } };
  assert.equal(onchainSeedToken(p2p, {}), null, "off by default");
  assert.equal(onchainSeedToken(p2p, { COD_SEED_ONCHAIN: "1" }), `seed=/ip4/34.9.9.9/tcp/4001/p2p/${A}`);
  assert.equal(onchainSeedToken(p2p, { COD_SEED_ONCHAIN: "1", COD_SEED_ADVERTISE: "0" }), null, "advertise opt-out wins");
  assert.equal(onchainSeedToken({ peerId: A, opts: { announce: ["/ip4/192.168.1.9/tcp/4001"] } }, { COD_SEED_ONCHAIN: "1" }), null);
});

test("seed book: hints are never re-served, verified seeds are (while fresh), persisted, bounded", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-seedbook-"));
  let t = 1_000_000;
  const book = new S.SeedBook({ file: path.join(dir, "seeds.json"), max: 4, now: () => t });
  book.hint(A, [`/ip4/34.1.1.1/tcp/1/p2p/${A}`]);
  book.verified(B, [`/ip4/34.1.2.1/tcp/1/p2p/${B}`, `/ip4/192.168.1.2/tcp/1/p2p/${B}`]);
  assert.deepEqual(book.servable().map((s) => s.peerId), [B]);
  assert.deepEqual(book.servable()[0].addrs, [`/ip4/34.1.2.1/tcp/1/p2p/${B}`], "LAN address not served to the internet");
  assert.equal(book.servable({ allow: S.allowedClasses({ lan: true, connClass: "lan" }) })[0].addrs.length, 2);
  assert.deepEqual(book.servable({ exclude: [B] }), []);
  assert.deepEqual(book.dialable().map((s) => s.peerId), [B, A], "verified first, hints after");
  book.hint(B, [`/ip4/6.6.6.6/tcp/1/p2p/${B}`]);
  assert.equal(book.seeds.get(B).hint, false, "a hint cannot overwrite a verified seed");
  t += 2 * DAY;
  assert.deepEqual(book.servable(), [], "stale after 24 h");
  book.verified(B, [`/ip4/34.1.2.1/tcp/1/p2p/${B}`]);
  assert.equal(book.seeds.get(B).firstVerified, 1_000_000, "first-verified time kept");
  book.listSeq = 7;
  book.self = { addrs: [`/ip4/34.9.9.9/tcp/1/p2p/${H}`], at: t };
  book.save();
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "seeds.json")).mode & 0o777, 0o600); // Windows: ACLs of the node home (acl.js)
  const again = new S.SeedBook({ file: path.join(dir, "seeds.json"), now: () => t });
  assert.equal(again.listSeq, 7);
  assert.deepEqual([...again.seeds.keys()].sort(), [A, B].sort());
  for (const id of [C, D, E, F]) book.hint(id, [`/ip4/34.3.${id.length}.${ids.indexOf(id)}/tcp/1/p2p/${id}`]);
  assert.ok(book.seeds.size <= 4 && book.seeds.has(B), "bounded; hints evicted before verified seeds");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("export: self + seeds verified long enough; public addresses only; signs and round-trips", () => {
  let t = 10 * DAY;
  const book = new S.SeedBook({ now: () => t });
  book.self = { addrs: [`/ip4/34.120.0.10/tcp/4001/p2p/${A}`, `/ip4/192.168.1.10/tcp/4001/p2p/${A}`], at: t };
  t -= 3 * 3600e3; book.verified(B, [`/ip4/51.1.1.1/tcp/4001/p2p/${B}`]); // seen 3 h ago ...
  book.verified(C, [`/ip4/52.1.1.1/tcp/4001/p2p/${C}`]);
  t += 3 * 3600e3; book.verified(B, [`/ip4/51.1.1.1/tcp/4001/p2p/${B}`]); // ... and now: up 3 h
  book.verified(D, [`/ip4/53.1.1.1/tcp/4001/p2p/${D}`, `/ip4/10.1.1.1/tcp/4001/p2p/${D}`]); // just appeared
  book.hint(E, [`/ip4/54.1.1.1/tcp/4001/p2p/${E}`]);
  const list = S.buildSeedList(book, { chainId: 84532, network: "base-sepolia", now: t, minAgeMs: 3600e3, include: [`/ip4/192.168.9.9/tcp/1/p2p/${F}`, `/dns4/seed.example.org/tcp/443/wss/p2p/${G}`] });
  const flat = list.seeds.flatMap((s) => s.addrs);
  assert.ok(flat.every((a) => S.addrClass(a) === "public"), flat.join(" "));
  const peers = list.seeds.map((s) => s.addrs[0].split("/p2p/").pop());
  assert.deepEqual(peers, [G, A, B], "manual include, self, then seeds up >= 1 h (C was seen only once, D just appeared, E is a hint)");
  assert.ok(list.expiresAt - list.issuedAt <= 30 * DAY);
  const k = S.generateSeedKey();
  const v = S.verifySeedList(S.signSeedList(list, k.privateKeyPem), { keys: [k.publicKey], chainId: 84532, network: "base-sepolia", now: t });
  assert.equal(v.ok, true, v.reason);
});

test("/cod/seeds handler: rate-limited; LAN addresses only to LAN requesters on LAN networks; opt-out stops self-advertising", async () => {
  const mk = (o) => {
    const cod = { peerId: H, opts: { announce: ["/ip4/34.120.0.77/tcp/4001"] }, addrs: () => ["/ip4/192.168.1.7/tcp/4001", "/ip4/127.0.0.1/tcp/4001", "/ip4/34.120.0.77/tcp/4001"], relayNet: { reachable: new Set() }, node: { services: {} } };
    const svc = new S.SeedService(cod, { minUptimeMs: 0, ...o });
    svc.book.verified(A, [`/ip4/34.1.1.1/tcp/1/p2p/${A}`, `/ip4/192.168.1.3/tcp/1/p2p/${A}`]);
    return svc;
  };
  const pubConn = { remoteAddr: "/ip4/81.2.10.2/tcp/5555" }, lanConn = { remoteAddr: "/ip4/192.168.1.20/tcp/5555" };
  const svc = mk({ lan: true });
  const r1 = svc.serve({}, B, pubConn);
  assert.deepEqual(r1.self, [`/ip4/34.120.0.77/tcp/4001/p2p/${H}`], "owner-announced public address advertised");
  assert.ok(JSON.stringify(r1).match(/192\.168|127\.0/) === null, "nothing private to an internet requester");
  const r2 = svc.serve({}, C, lanConn);
  assert.ok(r2.self.includes(`/ip4/192.168.1.7/tcp/4001/p2p/${H}`) && !r2.self.some((a) => a.includes("127.0.0.1")), "LAN requester gets LAN, not loopback");
  assert.ok(r2.seeds[0].addrs.includes(`/ip4/192.168.1.3/tcp/1/p2p/${A}`));
  assert.ok(!JSON.stringify(mk({ lan: false }).serve({}, C, lanConn)).includes("192.168"), "internet networks never exchange LAN addresses");
  assert.deepEqual(svc.serve({}, D, pubConn).seeds.map((s) => s.addrs[0].split("/p2p/").pop()), [A]);
  assert.ok(!("self" in mk({ advertise: false }).serve({}, B, pubConn)), "COD_SEED_ADVERTISE=0: never lists itself");
  assert.ok(!JSON.stringify(svc.serve({}, A, { remoteAddr: "/ip4/34.1.1.1/tcp/9" })).includes(A), "requester is not told about itself");
  // per-peer limit: 2 per 5 minutes
  svc.serve({}, E, pubConn); svc.serve({}, E, { remoteAddr: "/ip4/81.2.10.3/tcp/1" });
  assert.throws(() => svc.serve({}, E, { remoteAddr: "/ip4/81.2.10.4/tcp/1" }), /rate-limited/);
  // per-IP limit: 6 per minute from one public IP, whatever the peer id
  const s2 = mk({});
  for (let i = 0; i < 6; i++) s2.serve({}, ids[i], { remoteAddr: "/ip4/81.9.9.9/tcp/1" });
  assert.throws(() => s2.serve({}, ids[6], { remoteAddr: "/ip4/81.9.9.9/tcp/1" }), /rate-limited/);
  // AutoNAT-only node: not a candidate until it has been confirmed for min uptime
  const s3 = new S.SeedService({ peerId: H, opts: { announce: [] }, addrs: () => [], relayNet: { reachable: new Set(["/ip4/34.120.0.88/tcp/4001"]) }, node: { services: {} } }, { minUptimeMs: 60e3 });
  s3.tick();
  assert.deepEqual(s3.selfSeed(), [], "confirmed just now: not yet");
  s3.confirmedSince -= 61e3;
  assert.deepEqual(s3.selfSeed(), [`/ip4/34.120.0.88/tcp/4001/p2p/${H}`]);
  s3.cod.relayNet.reachable.clear(); s3.tick();
  assert.deepEqual(s3.selfSeed(), [], "no longer reachable: withdrawn");
});

test("seedConfig env switches", () => {
  const d = S.seedConfig({});
  assert.deepEqual([d.advertise, d.exchange, d.minUptimeMs, d.allowHttp], [true, true, 30 * 60e3, false]);
  const o = S.seedConfig({ COD_SEED_ADVERTISE: "0", COD_SEED_EXCHANGE: "0", COD_SEED_MIN_UPTIME_MIN: "5", COD_SEED_MIRRORS: "https://a/x, https://b/y", COD_SEED_KEYS: "ed25519:x" });
  assert.deepEqual([o.advertise, o.exchange, o.minUptimeMs, o.mirrors, o.keys], [false, false, 5 * 60e3, ["https://a/x", "https://b/y"], ["ed25519:x"]]);
});
