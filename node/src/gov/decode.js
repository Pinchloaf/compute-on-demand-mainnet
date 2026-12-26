// Lane G: decode a governance batch by code (ABI), never from the description. The approval page and the voter policy see
// only these fields (design 7.3 / RT-02d).
import { createRequire } from "node:module";
import { ethers } from "ethers";

const require = createRequire(import.meta.url);
const abi = (n) => require("../../abi/" + n + ".json").abi;
export const ABI = { Governor: abi("Governor"), ParamRegistry: abi("ParamRegistry"), ReleaseRegistry: abi("ReleaseRegistry"), ReviewerBook: abi("ReviewerBook"), StakeSnapshot: abi("StakeSnapshot"), Timelock: abi("Timelock") };
export const IFACE = Object.fromEntries(Object.entries(ABI).map(([k, v]) => [k, new ethers.Interface(v)]));

export const PARAMS = ["tipBps", "tipRecipient", "disputeWindow", "verifyWindow", "claimWindow", "challengeCooldown", "challengeBondBps", "challengeBondMin", "verifierShareBps", "maxVerifierAttempts", "repeatOffenderLosses", "appealWindow", "minDisputeVerifiers", "providerDisputeStake", "minDisputableAmount", "maxJobAmount", "maxSessionHold", "maxEscrowBalance", "minStake", "verifierStake", "unbondingPeriod", "verifierMinAge", "maxStakePerWallet", "sentinel", "arbiter", "sequencerFeed"];
export const ADDRESS_PARAMS = new Set([1, 23, 24, 25]);
export const TIMES = ["proposerAge", "stakeAge", "reviewS", "reviewR", "reviewG", "voteS", "voteR", "voteG", "voteF", "timelockT0", "timelockT1", "timelockT2", "timelockT3", "flagWindow", "grace", "cooldown", "swing", "raiseInterval"];
export const CLASS = { 1: "settings", 2: "release", 3: "meta", 4: "flag" };
export const STATE = ["None", "Review", "Voting", "Defeated", "Succeeded", "Queued", "Executed", "Failed", "Expired", "Vetoed", "Canceled", "Flagged"];

/**
 * addrs: { params, releases, governor } (lower-case compare). reader (optional): { rule(p), get(setId, p), time(i) } async,
 * used to show the current value and the bounds check.
 */
export async function decodeBatch(targets, datas, addrs, reader = null) {
  const lc = (a) => String(a || "").toLowerCase();
  const actions = [];
  for (let i = 0; i < targets.length; i++) {
    const t = lc(targets[i]);
    const d = datas[i];
    const which = t === lc(addrs.params) ? "ParamRegistry" : t === lc(addrs.releases) ? "ReleaseRegistry" : t === lc(addrs.governor) ? "Governor" : null;
    if (!which) { actions.push({ i, target: targets[i], error: "target is not a governance contract", selector: String(d).slice(0, 10) }); continue; }
    let f;
    try { f = IFACE[which].parseTransaction({ data: d }); } catch { actions.push({ i, target: which, error: "unknown selector " + String(d).slice(0, 10) }); continue; }
    const a = { i, target: which, fn: f.name, selector: f.selector, args: f.args.toArray().map((x) => (typeof x === "bigint" ? x.toString() : Array.isArray(x) ? x.map(String) : String(x))) };
    if (which === "ParamRegistry" && f.name === "set") {
      const [setId, p, v] = [Number(f.args[0]), Number(f.args[1]), f.args[2]];
      a.kind = "param";
      a.setId = setId;
      a.param = PARAMS[p] || "param#" + p;
      a.paramId = p;
      a.value = ADDRESS_PARAMS.has(p) ? ethers.getAddress(ethers.toBeHex(v, 20)) : v.toString();
      if (reader) {
        try {
          const cur = await reader.get(setId, p);
          a.current = ADDRESS_PARAMS.has(p) ? ethers.getAddress(ethers.toBeHex(cur, 20)) : cur.toString();
          if (!ADDRESS_PARAMS.has(p)) {
            const r = await reader.rule(p);
            a.bounds = { min: r.min.toString(), max: r.max.toString() };
            a.boundsOk = v >= r.min && v <= r.max;
            a.ratio = cur > 0n ? Number(v) / Number(cur) : null;
          }
        } catch (e) { a.error = "cannot read current value: " + e.message; }
      }
      a.summary = "set " + a.param + " of set " + setId + " to " + a.value + (a.current != null ? " (now " + a.current + ")" : "");
    } else if (which === "Governor" && f.name === "setTime") {
      a.kind = "time";
      a.timeId = Number(f.args[0]);
      a.param = TIMES[a.timeId] || "time#" + a.timeId;
      a.value = f.args[1].toString();
      if (reader && reader.time) try { a.current = (await reader.time(a.timeId)).toString(); } catch {}
      a.summary = "set governance time " + a.param + " to " + a.value + " s" + (a.current != null ? " (now " + a.current + " s)" : "");
    } else if (which === "ReleaseRegistry" && f.name === "endorse") {
      a.kind = Number(f.args[0]) === 1 ? "contract_set" : "node_release";
      a.version = f.args[2].toString();
      a.activationDelay = f.args[1].toString();
      a.minVersion = f.args[3].toString();
      a.artifactHash = f.args[5];
      a.wiringHash = f.args[6];
      a.initHashes = f.args[7].map(String);
      a.summary = "endorse " + a.kind.replace("_", " ") + " v" + a.version + (a.kind === "contract_set" ? " (" + a.initHashes.length + " init code hashes)" : " (sha256 " + String(a.artifactHash).slice(0, 18) + "..., min " + a.minVersion + ")");
    } else if (which === "ReleaseRegistry" && f.name === "revoke") {
      a.kind = "revoke";
      a.summary = "revoke release entry " + a.args[0];
    } else {
      a.kind = "meta";
      a.summary = which + "." + f.name + "(" + a.args.join(", ") + ")";
    }
    actions.push(a);
  }
  return { actions, kinds: [...new Set(actions.map((a) => a.kind || "invalid"))], invalid: actions.some((a) => a.error) };
}
