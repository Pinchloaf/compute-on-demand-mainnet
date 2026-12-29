// Plain-language decline reasons for buyer-facing MCP and CLI output. Internal codes stay unchanged.
export const DECLINE_TEXT = {
  no_gas: "host can't pay gas to submit results right now; another host will be tried",
  below_gas_cost: "this job pays less than the host's gas cost to submit the result; raise max price",
  no_deposit: "host only accepts jobs without dispute protection because it has no dispute deposit",
  daily_limit: "host has reached its daily job limit",
  busy: "host is busy with other jobs",
  max_hop: "host declined because this job has passed through too many hosts",
  loop: "host declined because this job loops back to a host already working on it",
};

export function declineText(s) {
  if (typeof s !== "string") return s;
  s = s.replace(/\bno_gas: this provider cannot pay gas to commit a result and no gas relayer is reachable/g, DECLINE_TEXT.no_gas);
  s = s.replace(/\bbelow_gas_cost: payout \$[0-9.]+ after the 2% tip is less than the estimated commit gas \$[0-9.]+/g, DECLINE_TEXT.below_gas_cost);
  return s.replace(/\b(no_gas|below_gas_cost|no_deposit|daily_limit)\b/g, (m) => DECLINE_TEXT[m]);
}

const FIELDS = new Set(["reason", "error", "errors", "note", "message", "lastError"]);
const CONTAINERS = new Set(["declines", "dropped", "busySkipped", "market", "pieces", "slots", "attempts", "retries", "batch", "jobs", "detail"]);

// Presentation copy only; never changes delivered job results or stored records.
export function readableDeclines(v, key = "", depth = 0) {
  if (typeof v === "string") return FIELDS.has(key) ? declineText(v) : v;
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) {
    let changed = false;
    const out = v.map((x) => {
      let y;
      if (key === "declines" && x && typeof x === "object" && typeof x.reason === "string" && Object.hasOwn(DECLINE_TEXT, x.reason)) {
        y = { ...x, code: x.code || x.reason, reason: DECLINE_TEXT[x.reason] };
      } else y = readableDeclines(x, FIELDS.has(key) ? key : "", depth + 1);
      if (y !== x) changed = true;
      return y;
    });
    return changed ? out : v;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return v;
  let out = v;
  for (const [k, x] of Object.entries(v)) {
    const y = FIELDS.has(k) || CONTAINERS.has(k) ? readableDeclines(x, k, depth + 1) : x;
    if (y !== x) {
      if (out === v) out = { ...v };
      out[k] = y;
    }
  }
  return out;
}

export function printReadable(o) {
  const v = readableDeclines(o);
  console.log(typeof v === "string" ? declineText(v) : JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x), 2));
}
