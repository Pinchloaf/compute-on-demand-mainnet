// Read-only dashboard client: polls /api/state. Everything is rendered with textContent (no HTML injection from peers).
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = String(text); if (cls) e.className = cls; return e; };
const short = (s, n = 6) => (s && s.length > 2 * n + 1 ? s.slice(0, n) + "…" + s.slice(-n) : s || "–");
const usd = (v, d = 6) => (v == null ? "–" : "$" + Number(v).toFixed(d).replace(/0+$/, "").replace(/\.$/, ".00"));
const bytes = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : b > 1e6 ? (b / 1e6).toFixed(2) + " MB" : b > 1e3 ? (b / 1e3).toFixed(1) + " kB" : (b || 0) + " B");
const nLabel = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;
const dur = (s) => { const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return (d ? d + "d " : "") + (h ? h + "h " : "") + m + "m " + (s % 60) + "s"; };
const cellText = (c) => (c instanceof Node ? c.textContent : c == null ? "–" : String(c));
// volatile: column indexes that change on their own every poll (e.g. the open-bids countdown). When only those cells
// changed and the rows (identity, order, every other cell) are the same, update just those cells' text in place so the
// existing DOM nodes, and any text the user selected in the other cells, stay mounted.
function table(id, head, rows, { volatile = [] } = {}) {
  const t = $(id);
  const sig = JSON.stringify([head, rows.map((r) => r.map(cellText))]);
  if (t.dataset.sig === sig) return; // identical poll: keep the current selection mounted
  if (volatile.length && rows.length && t.dataset.stableSig != null) {
    const stableSig = JSON.stringify([head, rows.map((r) => r.map((c, i) => (volatile.includes(i) ? null : cellText(c))))]);
    const trs = typeof t.querySelectorAll === "function" ? [...t.querySelectorAll("tr")] : [];
    if (t.dataset.stableSig === stableSig && trs.length === rows.length + 1) {
      let ok = true;
      rows.forEach((row, ri) => {
        const tds = trs[ri + 1].children;
        if (!tds || tds.length !== row.length) { ok = false; return; }
        for (const i of volatile) {
          const td = tds[i];
          if (!td || row[i] instanceof Node) { ok = false; return; }
          const text = cellText(row[i]);
          if (td.textContent !== text) td.textContent = text;
        }
      });
      if (ok) { t.dataset.sig = sig; return; }
    }
  }
  t.dataset.sig = sig;
  t.dataset.stableSig = volatile.length ? JSON.stringify([head, rows.map((r) => r.map((c, i) => (volatile.includes(i) ? null : cellText(c))))]) : undefined;
  t.replaceChildren();
  const tr = el("tr"); head.forEach((h) => tr.append(el("th", h))); t.append(tr);
  if (!rows.length) { const r = el("tr"); const td = el("td", "none", "mut"); td.colSpan = head.length; r.append(td); t.append(r); return; }
  for (const row of rows) { const r = el("tr"); row.forEach((c) => r.append(c instanceof Node ? (() => { const td = el("td"); td.append(c); return td; })() : el("td", c))); t.append(r); }
}
function dl(id, pairs) {
  const d = $(id);
  const sig = JSON.stringify(pairs.map(([k, v]) => [k, cellText(v)]));
  if (d.dataset.sig === sig) return;
  d.dataset.sig = sig;
  const dts = typeof d.querySelectorAll === "function" ? d.querySelectorAll("dt") : [];
  const dds = typeof d.querySelectorAll === "function" ? d.querySelectorAll("dd") : [];
  if (dts.length !== pairs.length || dds.length !== pairs.length) {
    d.replaceChildren();
    for (const [k, v] of pairs) { d.append(el("dt", k)); const dd = el("dd"); v instanceof Node ? dd.append(v) : (dd.textContent = v == null ? "–" : String(v)); d.append(dd); }
    return;
  }
  pairs.forEach(([k, v], i) => {
    if (dts[i].textContent !== String(k)) dts[i].textContent = String(k);
    if (v instanceof Node) { dds[i].replaceChildren(); dds[i].append(v); return; }
    const next = v == null ? "–" : String(v);
    if (dds[i].textContent !== next) dds[i].textContent = next;
  });
}
const yn = (v) => (v == null ? el("span", "?", "mut") : el("span", v ? "yes" : "no", v ? "yes" : "no"));
function render(s) {
  const st = $("status");
  st.textContent = !s.chain.configured ? "no chain configured" : s.chain.pending ? "chain loading…" : s.chain.stale ? `chain stale · block ${s.chain.block}` : s.chain.ok ? `chain OK · block ${s.chain.block}` : "chain error";
  st.className = "pill " + (s.chain.ok && !s.chain.stale ? "ok" : s.chain.stale ? "warn" : s.chain.configured && !s.chain.pending ? "bad" : "");
  const tiles = [["agents connected", s.peers.agents], ["registered on-chain", s.peers.registered], ["providers online", s.providersOnline], ["relay circuits", s.relay.activeCircuits], ["DHT routing table", s.dht.routingTableSize], ["gossip msgs/min", s.gossip.perMinute], ["jobs done (1h)", s.jobs.lastHour.completed]];
  $("tiles").replaceChildren(...tiles.map(([k, v]) => { const t = el("div", null, "tile"); t.append(el("b", v), el("span", k)); return t; }));
  const caps = $("caps"); caps.replaceChildren();
  const max = Math.max(1, ...Object.values(s.providersByCapability));
  for (const [c, n] of Object.entries(s.providersByCapability)) { const b = el("div", null, "bar"); const i = el("i", null, n > 0 ? "has-providers" : ""); i.style.width = (n / max) * 160 + "px"; b.append(el("code", c.replace("/cod/", "")), i, el("span", n)); caps.append(b); }
  dl("net", [["relay", s.relay.enabled ? `on · ${nLabel(s.relay.reservations, "reservation", "reservations")} · ${nLabel(s.relay.activeCircuits, "active circuit", "active circuits")} (${s.relay.circuitsTotal} total)` : "off"], ["relayed traffic", `${bytes(s.relay.relayedBytes)} (${bytes(s.relay.relayBps)}/s)`], ["bandwidth", `in ${bytes(s.bandwidth.totalIn)} · out ${bytes(s.bandwidth.totalOut)}`], ["rate", `${bytes(s.bandwidth.inBps)}/s in · ${bytes(s.bandwidth.outBps)}/s out`], ["DHT routing table", nLabel(s.dht.routingTableSize, "peer", "peers")], ["gas relayer", s.relayer && s.relayer.enabled ? `on · ${s.relayer.relayed} relayed · ${s.relayer.refused} refused` : "off"], ["gossip / min", Object.entries(s.gossip.byTopic).map(([t, n]) => `${t.split("/")[2]} ${n}`).join(" · ") || "0"]]);
  const q = s.ratings || {};
  dl("ratings", q.contract ? [["contract", q.contract], ["ratings (24h)", `${q.last24h} · ${q.counted24h} counted · ${q.ignored24h} not counted`], ["avg stars (24h, weighted)", q.avgStars24h != null ? q.avgStars24h + "★" : "–"], ["ratings (scanned)", q.allTime]] : [["contract", "none on this network"]]);
  const j = s.jobs;
  table("jobs", ["window", "completed", "failed", "challenged", "volume"], [["last hour", j.lastHour], ["last day", j.lastDay], ["all (scanned)", j.allTime]].map(([k, w]) => [k, w.completed, w.failed, w.challenged, usd(w.volumeUsd)]));
  const c = s.chain;
  dl("chain", c.configured ? [["status", c.pending ? "loading" : c.stale ? "stale: " + (c.error || "refresh failed") : c.ok ? "connected" : "error: " + (c.error || "")], ["network", c.network], ["block", c.block], ["rpc latency", c.latencyMs != null ? c.latencyMs + " ms" : null], ["registered providers", c.registeredProviders], ["arbiter", c.arbiter]] : [["status", "not configured"], ["hint", "copy the network's chain.json into the node home to see jobs and volume"]]);
  const rows = Object.entries(s.market.stats).filter(([, m]) => m.openBids || m.providersAsking || m.fills24h).map(([t, m]) => [t, m.openBids, m.bestBidRatio != null ? m.bestBidRatio.toFixed(2) + "×" : "–", m.bestAskRatio != null ? m.bestAskRatio.toFixed(2) + "×" : "–", m.providersAsking, m.medianFillRatio != null ? m.medianFillRatio.toFixed(2) + "×" : "–", usd(m.lastFillUsd), `${m.fills1h} / ${m.fills24h}`, usd(m.volume24hUsd), m.recentFills.map((f) => usd(f.priceUsd)).join(", ") || "–"]);
  table("market", ["job type", "open bids", "best bid", "best ask", "asks", "median fill", "last fill", "fills 1h/24h", "volume 24h", "recent fills"], rows);
  table("models", ["kind", "model", "details", "providers", "best ask", "median fill", "fills 24h"], (s.modelsOnline || []).map((m) => [m.kind, m.id, m.kind === "llm" ? [m.paramsB != null ? m.paramsB + "B" : null, m.quant, m.contextLength ? m.contextLength + " ctx" : null, m.tokensPerSec ? m.tokensPerSec + " tok/s" : null].filter(Boolean).join(" · ") : m.kind === "image" ? [m.family, m.maxResolution ? "max " + m.maxResolution + "px" : null, (m.loras || []).length ? "LoRAs: " + m.loras.join(", ") : null].filter(Boolean).join(" · ") : "–", m.providers, m.bestAskRatio != null ? m.bestAskRatio.toFixed(2) + "×" : "–", m.medianFillRatio != null ? m.medianFillRatio.toFixed(2) + "×" : "–", m.fills24h]));
  table("bids", ["bid", "job type", "max price", "list price", "trusted only", "expires in"], s.market.openBids.map((b) => [short(b.bidId, 4), b.tool, usd(b.maxPriceUsd), usd(b.refUsd), b.trustedOnly ? "yes" : "no", b.expiresInSec + "s"]), { volatile: [5] });
  table("peers", ["peer id", "name", "wallet", "on-chain", "trusted", "reputation", "quality", "capabilities", "models", "link"], s.peers.list.map((p) => [short(p.peerId), p.name || "–", short(p.wallet, 5), yn(p.registered), yn(p.trusted), p.reputation != null ? p.reputation + "%" : "–", p.quality ? (p.quality.ratings ? `${p.quality.stars.toFixed(2)}★ (${p.quality.ratings} ratings, ${p.quality.raters} buyers)` : "unrated") : "–", p.capabilities.map((x) => x.replace("/cod/", "")).join(" ") || "–", (p.models || []).join(", ") || "–", p.relayed ? "relayed" : p.direction || "–"]));
  const n = s.node;
  const mining = s.mining || { state: "off", jobsDoneToday: 0 };
  const miningLabel = mining.state === "paused_for_job" ? "paused for a job" : mining.state === "resuming" ? "resuming" : mining.state === "mining" ? "mining" : "off";
  dl("mining", [["state", miningLabel], ["jobs done today", mining.jobsDoneToday ?? 0]]);
  dl("node", [["peer id", n.peerId], ["uptime", dur(n.uptimeSec)], ["process", `CPU ${n.cpuPct}% · RAM ${n.rssMb} MiB (heap ${n.heapMb} MiB)`], ["system", `load ${n.systemLoad.join(" / ")} · free ${n.systemFreeMemMb} / ${n.systemTotalMemMb} MiB`], ["platform", n.platform], ["share these addresses", n.addrs.join("\n")]]);
}
let pollSeq = 0, appliedSeq = 0;
async function tick() {
  const n = ++pollSeq;
  try {
    const r = await fetch("/api/state", { cache: "no-store" });
    const s = await r.json();
    if (n < appliedSeq) return; // BUG-030: a slower older poll must not overwrite a newer /api/state
    appliedSeq = n;
    render(s);
  } catch (e) {
    if (n < appliedSeq) return;
    appliedSeq = n; // a newer failed poll must not be overwritten by an older success
    const st = $("status"); st.textContent = "dashboard offline"; st.className = "pill bad";
  }
}
tick(); setInterval(tick, 3000);
