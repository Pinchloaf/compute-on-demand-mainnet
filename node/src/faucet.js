// Testnet faucet help for AI agents (COD-85). Base Sepolia ONLY.
//
// An LM Studio chat model usually has no web or HTTP tool, so "go to the faucet" instructions alone do not let it fund
// itself. On Base Sepolia the MCP server therefore offers testnet_faucet: it asks a free, no-sign-in, no-captcha public
// faucet (A2AWire's agent faucet, POST https://a2awire.com/agents/faucet/invoke) to send test ETH and/or test USDC to
// this PC's own wallet. Verified 2026-12-25 from the build box with a fresh throwaway address: ETH drip 0.0005 ETH
// (task request_testnet_eth), USDC drip 0.05 USDC of Circle's Base Sepolia USDC 0x036CbD53842c5426634e7929541eC2318f3dCF7e
// (task request_testnet_usdc WITH "asset":"usdc"; without that field the same task sent ETH). One drip per address per
// asset per 24 h (HTTP 429 during the cooldown).
//
// Safety: the request carries only a public wallet address. The address is never taken from the agent: it is this
// server's own wallet, or (easy installer) this PC's seller wallet. Nothing is sent on any chain but Base Sepolia
// (84532), so a mainnet or local node never contacts a testnet faucet.
import path from "node:path";
import { chainConfig, home } from "./context.js";

export const BASE_SEPOLIA = 84532;
export const TESTNET_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const AGENT_FAUCET_URL = "https://a2awire.com/agents/faucet/invoke";
export const CIRCLE_FAUCET_URL = "https://faucet.circle.com/";
export const BASE_FAUCETS_URL = "https://docs.base.org/get-started/get-funds";
export const CDP_FAUCET_URL = "https://portal.cdp.coinbase.com/products/faucet";

/** chain.json chainId of this node, or null when there is no chain config. Never throws. */
export function nodeChainId(rt) {
  try {
    const cfg = rt?.cfg || chainConfig(rt?.env || process.env);
    return cfg?.chainId != null ? Number(cfg.chainId) : null;
  } catch {
    return null;
  }
}
export const isBaseSepolia = (rt) => nodeChainId(rt) === BASE_SEPOLIA;

export const FAUCET_INSTRUCTIONS =
  " Testnet funding (Base Sepolia only): if wallet_balance shows too little USDC (to buy jobs) or ETH (for gas), call " +
  "testnet_faucet with asset 'both' (or 'usdc' / 'eth'). It asks a free public faucet to send test tokens to this wallet: " +
  "no sign-in, no captcha, no key. It gives 0.05 test USDC and 0.0005 test ETH, once per asset per address per 24 hours. " +
  "Wait about 15 seconds, call wallet_balance again, then retry the job. For the seller wallet of this PC use wallet 'seller'. " +
  "If the faucet is rate-limited or fails, give the human owner the wallet address and these pages: test USDC " +
  CIRCLE_FAUCET_URL + " (choose Base Sepolia; CAPTCHA, done by a person), test ETH: the faucets listed at " + BASE_FAUCETS_URL +
  ". Never ask for or use a private key or seed phrase to get faucet funds, and never use testnet faucets for real money.";

export const FAUCET_HINT =
  "Base Sepolia testnet: you can fund this wallet yourself with the testnet_faucet tool (asset 'both', 'usdc' or 'eth'; " +
  "free, no sign-in), then call wallet_balance again. If it is rate-limited, ask the owner to use " + CIRCLE_FAUCET_URL +
  " (test USDC, Base Sepolia) or a Base Sepolia ETH faucet from " + BASE_FAUCETS_URL + " with this wallet address.";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const fail = (m, code) => Object.assign(new Error(m), { code });

/** Ask the public agent faucet for one asset. Returns a small result object; never throws for faucet-side refusals. */
export async function requestDrip(address, asset, { fetchFn = globalThis.fetch, url = AGENT_FAUCET_URL, timeoutMs = 60000 } = {}) {
  if (!ADDR.test(String(address))) throw fail("bad wallet address", "bad_address");
  if (asset !== "eth" && asset !== "usdc") throw fail("asset must be eth or usdc", "bad_asset");
  const body = { task: asset === "usdc" ? "request_testnet_usdc" : "request_testnet_eth", input: asset === "usdc" ? { address, asset: "usdc" } : { address } };
  let res, text;
  try {
    res = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    text = await res.text();
  } catch (e) {
    return { asset, ok: false, status: "unreachable", detail: String(e?.message || e).slice(0, 200) };
  }
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (res.ok && j?.output?.tx_hash) {
    const got = j.output.asset || asset;
    if (got !== asset) return { asset, ok: false, status: "unexpected_asset", detail: `faucet answered with ${got}`, tx: j.output.tx_hash };
    return { asset, ok: true, status: "sent", amount: asset === "usdc" ? `${j.output.amount_usdc ?? "0.05"} USDC` : "0.0005 ETH", tx: j.output.tx_hash, explorer: j.output.explorer_url || `https://sepolia.basescan.org/tx/${j.output.tx_hash}` };
  }
  const msg = String(j?.message || j?.error || text || "").slice(0, 200);
  if (res.status === 429) return { asset, ok: false, status: "rate_limited", detail: msg || "one drip per address per 24 h" };
  return { asset, ok: false, status: "failed", httpStatus: res.status, detail: msg };
}

/** Resolve which of THIS PC's wallets to fund. The agent cannot name an arbitrary address. */
export async function faucetTarget(rt, which, sellerAddressFn) {
  const w = which == null || which === "" ? "buyer" : String(which).toLowerCase();
  if (w === "buyer" || w === "agent" || w === "this") {
    if (!rt.wallet.exists()) throw fail("No wallet yet: finish the Compute on Demand setup first.", "no_wallet");
    return { wallet: "buyer", address: await rt.wallet.address() };
  }
  if (w === "seller") {
    if (!sellerAddressFn) throw fail("This server has no separate seller wallet; omit wallet or use 'buyer'.", "no_seller_wallet");
    const a = await sellerAddressFn();
    if (!a) throw fail("No seller wallet yet (run the setup app).", "no_wallet");
    return { wallet: "seller", address: a };
  }
  throw fail("wallet must be 'buyer' or 'seller'", "bad_wallet");
}

export function faucetTool(rt, { sellerAddressFn = null, fetchFn } = {}) {
  return {
    name: "testnet_faucet",
    description:
      "Base Sepolia testnet only: get free test USDC (0.05) and/or test ETH (0.0005, for gas) sent to this PC's wallet from a public faucet. " +
      "No sign-in, captcha or key needed. asset = 'both' (default), 'usdc' or 'eth'. wallet = 'buyer' (default; this agent's wallet) or 'seller' (this PC's seller wallet). " +
      "One drip per asset per address per 24 hours. Afterwards wait ~15 s and call wallet_balance." +
      (sellerAddressFn ? "" : " wallet 'seller' is not available on this server."),
    inputSchema: { type: "object", properties: { asset: { type: "string", enum: ["both", "usdc", "eth"] }, wallet: { type: "string", enum: sellerAddressFn ? ["buyer", "seller"] : ["buyer"] } }, required: [] },
    run: async (a = {}) => {
      const id = nodeChainId(rt);
      if (id !== BASE_SEPOLIA) throw fail(`testnet_faucet only works on the Base Sepolia test network (chain 84532); this node is on chain ${id ?? "unknown"}. Nothing was requested.`, "not_testnet");
      const asset = a.asset == null || a.asset === "" ? "both" : String(a.asset).toLowerCase();
      if (!["both", "usdc", "eth"].includes(asset)) throw fail("asset must be 'both', 'usdc' or 'eth'", "bad_asset");
      const target = await faucetTarget(rt, a.wallet, sellerAddressFn);
      const want = asset === "both" ? ["eth", "usdc"] : [asset];
      const results = [];
      for (const s of want) results.push(await requestDrip(target.address, s, fetchFn ? { fetchFn } : {}));
      const sent = results.filter((r) => r.ok).map((r) => r.asset);
      const limited = results.filter((r) => r.status === "rate_limited").map((r) => r.asset);
      const out = { network: "base-sepolia", ...target, results };
      if (sent.length) out.next = `Sent ${sent.join(" and ")}. Wait about 15 seconds, then call wallet_balance${target.wallet === "seller" ? " (seller_status shows the seller wallet)" : ""} to confirm, then retry.`;
      if (limited.length) out.rate_limited = `Already dripped ${limited.join(" and ")} to this address in the last 24 hours.`;
      if (sent.length < want.length) out.if_still_short = `If the balance is still too low, the human owner can get more test USDC at ${CIRCLE_FAUCET_URL} (choose Base Sepolia, CAPTCHA) and test ETH from a faucet listed at ${BASE_FAUCETS_URL}, using address ${target.address}.`;
      return out;
    },
  };
}

/** Add testnet_faucet (Base Sepolia only) to a tool list. */
export function withFaucetTool(rt, list, opts = {}) {
  return isBaseSepolia(rt) ? [...list, faucetTool(rt, opts)] : list;
}

/** wallet_balance / wallet_address output on Base Sepolia: say how to get test funds when the balance is low. */
export function withFundingHint(rt, name, out) {
  if (!isBaseSepolia(rt) || !out || typeof out !== "object") return out;
  if (name === "wallet_address") return { ...out, network: "base-sepolia", testnet_funding: FAUCET_HINT };
  if (name === "wallet_balance") {
    const low = !(Number(out.usdc) > 0) || !(Number(out.eth) > 0);
    return { ...out, network: "base-sepolia", ...(low ? { testnet_funding: FAUCET_HINT } : {}) };
  }
  return out;
}

const LOW_FUNDS = /insufficient USDC:|insufficient funds|needs ETH for gas|gas required exceeds|InsufficientFunds/i;
/** Append the faucet hint to low-balance errors on Base Sepolia. */
export function fundingErrorHint(rt, message) {
  return isBaseSepolia(rt) && LOW_FUNDS.test(String(message)) && !String(message).includes("testnet_faucet") ? `${message} ${FAUCET_HINT}` : message;
}

/** Easy installer: this PC's seller wallet address, or null. */
export function sellerAddressReader(L) {
  return async () => {
    const { AgentWallet } = await import("./wallet.js");
    const w = new AgentWallet({ home: path.join(L.seller, "wallet"), env: process.env });
    return w.exists() ? w.address() : null;
  };
}
