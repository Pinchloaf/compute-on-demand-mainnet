#!/usr/bin/env node
// cod-node: decentralized Compute on Demand node (wallet, worker, buyer MCP, bootstrap/relay).
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { createCodNode, isPrivateIPv4, safeLogText } from "./p2p.js";
import { deployAll, deployRatings, ALLOWED } from "./chain.js";
import { Runtime, home, nodeConfig, chainConfig, chainProvider } from "./context.js";

const HELP = `cod-node <command>

  wallet create [--payout 0x..]     create the agent wallet (owner passphrase from COD_OWNER_PASSPHRASE)
  wallet address | balance
  wallet withdraw [--amount USD]    send USDC to the owner's payout address
  wallet set-payout --address 0x..  (owner passphrase required)
  wallet export                     (owner passphrase required)
  worker [--stake USD]              earn: register on-chain, announce on the DHT, serve jobs/hosting
                                    (a --stake deposit needs the owner passphrase in COD_OWNER_PASSPHRASE)
  bootstrap [--relay]               run a community bootstrap node (DHT server + gossip), optionally a
                                    circuit-relay v2 server; prints the multiaddrs to share
  starter [--port 8787] [--host 127.0.0.1] [--no-relay] [--relayer]
                                    starter node: bootstrap + circuit relay + read-only dashboard
                                    (peers/agents, providers, relay, DHT, gossip, market, jobs, tips)
                                    --no-relay turns off explicit relay mode (this starter does not run the
                                    always-on circuit relay). COD_AUTO_RELAY=0 separately disables automatic
                                    relay promotion (a node that is confirmed public becoming a relay).
  start-earning [--stake USD] [--markdown 0.95]
                                    one step: wallet + hardware + market asks + on-chain registration
                                    (relayed if no ETH) + p2p; then keeps serving jobs
  earnings                          earnings summary (earned / spent / net / balance) from chain events
  ask --tool T --ratio R            (worker) minimum price as a ratio of the list price (tool,
                                    "tool@<model id>" for one model, "host" or "*"); saved to
                                    market.json, picked up live
  models                            exact models this PC would offer (LM Studio, ComfyUI checkpoints +
                                    LoRAs, Whisper) and their DHT keys /cod/llm/<model> ...
  mcp [--worker]                    MCP server on stdio for the agent (buyer tools; --worker also earns)
  seeds keygen [--key FILE]         new seed-list signing key (0600 file; prints ONLY the public key to ship in seedKeys)
  seeds export [--sign] [--key FILE] [--out FILE] [--include ADDR,..] [--days 14] [--max 32] [--min-age-min 60] [--chain-id N]
                                    [--allow-lan] (LAN-only networks: keep LAN addresses; never for internet lists)
                                    seed list from what this node (e.g. a starter) has verified: itself if it is a
                                    seed candidate + seeds seen reachable for >= min-age; public addresses only
  seeds verify FILE|URL [--keys ed25519:..,..]
                                    check a seed list's signature / chain / expiry (keys default: seedKeys)
  seeds show                        seeds this node knows (verified / hints) and whether it advertises itself
  deploy --rpc URL [--tip-bps 200] [--owner SAFE] [--pauser ADDR] [--max-job 50] [--max-escrow 10000] [--max-stake 100]
                                    deploy contracts (tip 50..1000 bps = 0.5%..10%, default 2%): anvil (unlocked account) or Base Sepolia
  deploy-ratings [--min-rated 0.01] [--max-per-job 5] [--max-per-buyer 20] [--diversity-stake 1] [--window-days 30]
                                    add the QualityRatings contract to the network in chain.json (no redeploy of the rest)
                                    (COD_DEPLOYER_KEY + --testnet). Mainnet is refused.

Home: ${home()}  (COD_NODE_HOME). Network config: node.json or COD_BOOTSTRAP / COD_RELAYS / COD_LISTEN.
Worker consent/limits/hosting live in COD_WORKER_HOME (use cod-worker consent / hosting / autonomy).`;

const args = process.argv.slice(2);
const flag = (k) => {
  const i = args.indexOf("--" + k);
  return i < 0 ? undefined : args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true;
};
const print = (o) => console.log(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

async function main() {
  const [cmd, sub] = args;
  const env = process.env;
  // --no-auto-relay: this host never becomes a circuit-relay v2 server automatically, even when AutoNAT confirms it is public
  if (args.includes("--no-auto-relay")) env.COD_AUTO_RELAY = "0";
  if (cmd === "wallet") {
    const rt = new Runtime(env);
    if (sub === "create") return print(await rt.wallet.create({ ownerPassphrase: env.COD_OWNER_PASSPHRASE, payoutAddress: flag("payout") }));
    if (sub === "address") return print({ address: await rt.wallet.address() });
    if (sub === "balance") return print(await rt.wallet.balance(await rt.chain(), rt.cfg));
    if (sub === "withdraw") return print(await rt.wallet.withdraw(await rt.chain(), rt.cfg, flag("amount") != null ? Number(flag("amount")) : undefined));
    if (sub === "set-payout") return print(await rt.wallet.setPayoutAddress(flag("address"), env.COD_OWNER_PASSPHRASE));
    if (sub === "export") return print(await rt.wallet.exportKey(env.COD_OWNER_PASSPHRASE));
  }
  if (cmd === "bootstrap") {
    const nc = nodeConfig(env);
    const node = await createCodNode({ home: home(env), ...nc, relay: !!flag("relay") || nc.relay, mdns: false });
    console.log(`cod-node bootstrap${flag("relay") || nc.relay ? " + relay" : ""} running. Share these addresses:`);
    for (const a of node.addrs()) console.log("  " + a);
    for (const t of ["/cod/offers/1", "/cod/avail/1", "/cod/prices/1", "/cod/market/1"]) node.subscribe(t, () => {}); // keep gossip mesh healthy
    process.on("SIGINT", () => node.stop().then(() => process.exit(0)));
    return;
  }
  if (cmd === "starter") {
    const { StarterNode } = await import("./starter.js");
    const nc = nodeConfig(env);
    const node = await createCodNode({ home: home(env), ...nc, relay: !flag("no-relay"), metrics: true });
    let chain = null, cfg = null, chainError = null;
    try {
      cfg = chainConfig(env);
      chain = await chainProvider(cfg);
    } catch (e) {
      chainError = e.message;
    }
    const st = await new StarterNode({ p2p: node, chain, cfg, chainError, log: (m) => console.error(safeLogText(m)) }).start();
    if (flag("relayer")) {
      // Opt-in gas relayer for agents without ETH. TESTNET/anvil only (chainProvider refuses mainnet).
      if (!chain) throw new Error("--relayer needs a chain.json");
      if (!env.COD_RELAYER_KEY) throw new Error("--relayer needs COD_RELAYER_KEY (a throwaway TESTNET key with a little test ETH)");
      const { Relayer } = await import("./gas.js");
      const { SafeNonceManager } = await import("./wallet.js");
      const signer = new SafeNonceManager(new ethers.Wallet(env.COD_RELAYER_KEY, chain));
      st.relayer = await new Relayer({ p2p: node, signer, cfg, log: (m) => console.error(safeLogText(m)) }).start();
      // C-05: the relayer wallet also completes stale-prone verifier draws network-wide (COD_DRAW_KEEPER=0: off)
      if (env.COD_DRAW_KEEPER !== "0") {
        const { DrawKeeper } = await import("./keeper.js");
        const { contracts: cs } = await import("./chain.js");
        const keeper = new DrawKeeper({ chain, c: cs(cfg, signer), gas: null, address: await signer.getAddress(), log: (m) => console.error(safeLogText(m)) });
        const kt = setInterval(() => keeper.tick().catch((e) => console.error("draw keeper: " + (e.shortMessage || e.message))), 10000);
        kt.unref?.();
        st.timers.push(kt);
      }
      console.log(`Gas relayer on (testnet): ${await signer.getAddress()}`);
    }
    const host = String(flag("host") || env.COD_DASHBOARD_HOST || "127.0.0.1");
    const port = Number(flag("port") || env.COD_DASHBOARD_PORT || 8787);
    const allow = String(flag("allow-host") || "").split(",").filter(Boolean);
    const url = await st.listen({ port, host, allowHosts: allow });
    console.log(`cod-node starter running (bootstrap${flag("no-relay") ? "" : " + circuit relay"}).`);
    console.log(`Dashboard (read-only): ${url}`);
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) console.log(`WARNING: dashboard bound to ${host}; it is read-only, but anyone who can reach it sees your peer list. Use --allow-host name:port for the Host header you browse with.`);
    console.log(chain ? `Chain: ${cfg.rpcUrl} (chain ${cfg.chainId})` : `Chain: not configured (${chainError}). P2P stats still work.`);
    console.log("Share these bootstrap addresses with other nodes (COD_BOOTSTRAP / node.json):");
    for (const a of node.addrs()) console.log("  " + a);
    if (!node.addrs().some((a) => { const m = /^\/ip4\/([\d.]+)\//.exec(a); return (m && !isPrivateIPv4(m[1])) || /^\/dns/.test(a); }))
      console.log("NOTE: no public address. Peers outside this LAN can't use these. On a server/VPS listen on its public IP (COD_LISTEN=/ip4/0.0.0.0/tcp/4001);\n      behind a router, forward the port and set COD_ANNOUNCE=/ip4/<public-ip>/tcp/<port>.");
    const bye = () => st.stop().then(() => node.stop()).then(() => process.exit(0));
    process.on("SIGINT", bye);
    process.on("SIGTERM", bye);
    return;
  }
  if (cmd === "start-earning") {
    process.on("unhandledRejection", (e) => console.error("[cod-node] unhandled rejection (kept running):", e && e.message ? e.message : e));
    const rt = new Runtime(env, { log: console.log });
    print(await rt.startEarning({ stakeUsd: Number(flag("stake") || 0), ownerPassphrase: env.COD_OWNER_PASSPHRASE, markdown: Number(flag("markdown") || 0.95) }));
    console.log("Serving jobs. Ctrl+C to stop.");
    process.on("SIGINT", () => rt.close().then(() => process.exit(0)));
    return;
  }
  if (cmd === "earnings") {
    const rt = new Runtime(env);
    print(await rt.earnings());
    return process.exit(0);
  }
  if (cmd === "ask") {
    const { saveAsk } = await import("./provider.js");
    return print(saveAsk(path.join(home(env), "market.json"), String(flag("tool")), Number(flag("ratio"))));
  }
  if (cmd === "models") {
    const { C, BK } = await import("./shared.js");
    const { modelCatalog, modelKeys, modelLabel } = await import("./models.js");
    const config = C.loadConfig(env);
    const cat = modelCatalog(await BK.probeAll(config), config);
    return print({ models: cat, labels: ["llm", "image", "audio"].flatMap((k) => cat[k].map((m) => `${k}: ${modelLabel(m)}`)), dhtKeys: modelKeys(cat) });
  }
  if (cmd === "worker") {
    const rt = new Runtime(env, { log: console.log });
    const p = await rt.provider({ stakeUsd: Number(flag("stake") || 0), ownerPassphrase: env.COD_OWNER_PASSPHRASE });
    console.log(`earning as ${p.address} peer ${p.p2p.peerId}\ncapabilities: ${p.capKeys.join(" ")}\naddrs: ${p.p2p.addrs().join(" ")}`);
    process.on("SIGINT", () => rt.close().then(() => process.exit(0)));
    return;
  }
  if (cmd === "mcp") {
    // Long-running: a stray rejection from background work must not take the node (and its other jobs) down.
    process.on("unhandledRejection", (e) => console.error("[cod-node] unhandled rejection (kept running):", e && e.message ? e.message : e));
    return (await import("./mcp.js")).runStdio(env, { worker: !!flag("worker") });
  }
  if (cmd === "seeds") {
    const S = await import("./seeds.js");
    const nc = nodeConfig(env);
    const keyFile = String(flag("key") || env.COD_SEED_KEY_FILE || path.join(home(env), "seed-signing-key.json"));
    if (sub === "keygen") return print({ ...S.writeSeedKeyFile(keyFile), note: "Keep this file private and backed up. Put publicKey in network.json seedKeys (and chain.json) so nodes trust lists it signs." });
    if (sub === "export") {
      const book = new S.SeedBook({ file: path.join(home(env), "seeds.json") });
      const num = (k, d) => (flag(k) != null && flag(k) !== true ? Number(flag(k)) : d);
      const chainId = flag("chain-id") != null && flag("chain-id") !== true ? Number(flag("chain-id")) : nc.seeds.chainId;
      if (chainId == null) console.error("WARNING: no chain id (no chain.json, no --chain-id): nodes on a network reject a list without its chain id");
      let doc = S.buildSeedList(book, { network: typeof flag("network") === "string" ? flag("network") : nc.seeds.network, chainId, include: String(flag("include") || "").split(",").filter(Boolean), days: num("days", 14), max: num("max", 32), minAgeMs: num("min-age-min", 60) * 60e3, seq: num("seq", Date.now()), allow: new Set(flag("allow-lan") ? ["public", "lan"] : ["public"]) });
      if (flag("sign")) doc = S.signSeedList(doc, S.loadSeedKeyFile(keyFile).privateKey);
      const out = JSON.stringify(doc, null, 1) + "\n";
      if (flag("out") && flag("out") !== true) {
        fs.writeFileSync(String(flag("out")), out);
        console.error(`wrote ${flag("out")}: ${doc.seeds.length} seed(s), seq ${doc.seq}, expires ${new Date(doc.expiresAt).toISOString()}${doc.sig ? `, signed by ${doc.keyId}` : " (UNSIGNED: nodes ignore it; add --sign)"}`);
        return;
      }
      return process.stdout.write(out);
    }
    if (sub === "verify") {
      const src = args[2];
      if (!src) throw new Error("seeds verify FILE|URL");
      const keys = flag("keys") ? String(flag("keys")).split(",").filter(Boolean) : nc.seeds.keys;
      const doc = /^https?:\/\//.test(src) ? await S.fetchSeedList(src, { allowHttp: env.COD_SEED_ALLOW_HTTP === "1" }) : JSON.parse(fs.readFileSync(src, "utf8"));
      const v = S.verifySeedList(doc, { keys, chainId: nc.seeds.chainId, network: nc.seeds.network });
      print(v);
      return process.exit(v.ok ? 0 : 2);
    }
    if (sub === "show") {
      const book = new S.SeedBook({ file: path.join(home(env), "seeds.json") });
      const all = [...book.seeds.values()];
      return print({ self: book.self, listSeq: book.listSeq, verified: all.filter((s) => !s.hint), hints: all.filter((s) => s.hint).length, advertise: env.COD_SEED_ADVERTISE !== "0" });
    }
    console.log(HELP);
    return;
  }
  if (cmd === "deploy") {
    const rpc = flag("rpc") || "http://127.0.0.1:8545";
    const provider = new ethers.JsonRpcProvider(rpc);
    const { chainId } = await provider.getNetwork();
    let signer;
    if (Number(chainId) === 31337) signer = await provider.getSigner(0);
    else if (Number(chainId) === 84532) {
      if (!flag("testnet") || !env.COD_DEPLOYER_KEY) throw new Error("Base Sepolia deploy needs --testnet and COD_DEPLOYER_KEY (a throwaway testnet key)");
      const { SafeNonceManager } = await import("./wallet.js");
      signer = new SafeNonceManager(new ethers.Wallet(env.COD_DEPLOYER_KEY, provider));
    } else throw new Error(`Refusing chain ${chainId}. Allowed: ${[...ALLOWED].map(([k, v]) => `${k} ${v}`).join(", ")}`);
    const cfg = { rpcUrl: rpc, ...(await deployAll(signer, { owner: flag("owner"), minStakeUsdc: Number(flag("min-stake") || 0), verifierStakeUsdc: flag("verifier-stake") != null ? Number(flag("verifier-stake")) : undefined, verifierMinAgeSec: flag("verifier-min-age") != null ? Number(flag("verifier-min-age")) : undefined, providerDisputeStakeUsdc: flag("dispute-stake") != null ? Number(flag("dispute-stake")) : undefined, disputeVerifiers: flag("dispute-verifiers") != null ? Number(flag("dispute-verifiers")) : undefined, pauser: flag("pauser") || undefined, limits: flag("max-job") != null || flag("max-stake") != null ? { maxJobUsdc: flag("max-job") != null ? Number(flag("max-job")) : undefined, maxSessionHoldUsdc: flag("max-job") != null ? Number(flag("max-job")) : undefined, maxEscrowBalanceUsdc: flag("max-escrow") != null ? Number(flag("max-escrow")) : undefined, maxStakePerWalletUsdc: flag("max-stake") != null ? Number(flag("max-stake")) : undefined } : undefined, tipBps: flag("tip-bps") != null ? Number(flag("tip-bps")) : env.COD_TIP_BPS != null ? Number(env.COD_TIP_BPS) : undefined })) };
    fs.mkdirSync(home(env), { recursive: true });
    fs.writeFileSync(path.join(home(env), "chain.json"), JSON.stringify(cfg, null, 2));
    return print(cfg);
  }
  if (cmd === "deploy-ratings") {
    const f = env.COD_CHAIN_FILE || path.join(home(env), "chain.json");
    const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
    const provider = new ethers.JsonRpcProvider(cfg.rpcUrl);
    const { chainId } = await provider.getNetwork();
    let signer;
    if (Number(chainId) === 31337) signer = await provider.getSigner(0);
    else if (Number(chainId) === 84532) {
      if (!flag("testnet") || !env.COD_DEPLOYER_KEY) throw new Error("Base Sepolia deploy needs --testnet and COD_DEPLOYER_KEY (a throwaway testnet key)");
      signer = new ethers.Wallet(env.COD_DEPLOYER_KEY, provider);
    } else throw new Error(`Refusing chain ${chainId}`);
    const num = (k) => (flag(k) != null ? Number(flag(k)) : undefined);
    const r = await deployRatings(signer, cfg, { minRatedUsdc: num("min-rated"), maxWeightPerJobUsdc: num("max-per-job"), maxWeightPerBuyerUsdc: num("max-per-buyer"), diversityMinStakeUsdc: num("diversity-stake"), rateWindowSec: num("window-days") != null ? Math.round(num("window-days") * 86400) : undefined });
    const out = { ...cfg, ratings: r.ratings, ratingsParams: r.ratingsParams, deployTxs: { ...(cfg.deployTxs || {}), ratings: r.tx } };
    fs.writeFileSync(f, JSON.stringify(out, null, 2));
    return print(out);
  }
  console.log(HELP);
}
main().catch((e) => {
  console.error("cod-node: " + e.message);
  process.exit(1);
});
