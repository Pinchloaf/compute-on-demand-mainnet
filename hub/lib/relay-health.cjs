"use strict";
// Relay & Network Health for the local hub dashboard.
// The local node writes COD_NODE_HOME/relay-health.json (node/src/relay-health.js). The hub only READS that file and
// re-shapes it into a fixed, bounded, text-only structure, so a tampered or corrupt file cannot inject anything.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_FILE = 256 * 1024;
const LEVELS = new Set(["offline", "single-relay", "fallback-only", "self-sustaining"]);
const SOURCES = new Set(["onchain", "cached", "gossip", "fallback"]);
const SOURCE_LABEL = { onchain: "on-chain ProviderRegistry", cached: "peer-exchanged/cached", gossip: "peer-exchanged/cached", fallback: "fallback seed" };
const HEALTH = new Set(["reachable", "recently-seen", "unreachable"]);
const AUTONAT = new Set(["off", "public", "owner-announced", "not-confirmed"]);
const AUTORELAY = new Set(["explicit-relay", "off", "opted-out", "active", "standby"]);

// Where a relay on this computer may have written its snapshot, in priority order:
//   COD_RELAY_HEALTH_FILE (exact file), COD_NODE_HOME (node / relay data dir),
//   ~/.cod-node (default for `cod-node bootstrap --relay` and `cod-node starter`),
//   ~/.compute-on-demand/seller or COD_EASY_HOME/seller (the easy installer's background seller, which can auto-relay).
function healthCandidates(env = process.env) {
  if (env.COD_RELAY_HEALTH_FILE) return [env.COD_RELAY_HEALTH_FILE];
  if (env.COD_NODE_HOME) return [path.join(env.COD_NODE_HOME, "relay-health.json")];
  const homeDir = os.homedir();
  const easy = env.COD_EASY_HOME || path.join(homeDir, ".compute-on-demand");
  return [path.join(homeDir, ".cod-node", "relay-health.json"), path.join(easy, "seller", "relay-health.json")];
}
// The explicit file / dir when configured; otherwise the most recently written snapshot among the standard locations.
function healthFile(env = process.env) {
  const cands = healthCandidates(env);
  if (cands.length === 1) return cands[0];
  let best = null, bestM = -1;
  for (const f of cands) {
    try { const st = fs.lstatSync(f); if (st.mtimeMs > bestM) { best = f; bestM = st.mtimeMs; } } catch {}
  }
  return best || cands[0];
}
const str = (v, n = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, n) : null);
const int = (v, max = 1e9) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.max(0, Math.min(max, Math.round(Number(v)))) : null);
const peer = (v) => (typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{10,80}$/.test(v) ? v : null);
const addr = (v) => (typeof v === "string" && v.length < 300 && /^\/[A-Za-z0-9.\/:_-]+$/.test(v) ? v : null);

function shape(j, { now = Date.now(), staleMs = 5 * 60e3 } = {}) {
  if (!j || typeof j !== "object" || j.v !== 1) return null;
  const s = j.self && typeof j.self === "object" ? j.self : {};
  const rs = s.reservations && typeof s.reservations === "object" ? s.reservations : {};
  const caps = s.caps && typeof s.caps === "object" ? s.caps : {};
  const relays = (Array.isArray(j.relays) ? j.relays : []).slice(0, 64).map((e) => {
    if (!e || typeof e !== "object") return null;
    const peerId = peer(e.peerId);
    if (!peerId) return null;
    const sources = [...new Set((Array.isArray(e.sources) ? e.sources : []).filter((x) => SOURCES.has(x)))];
    return {
      peerId,
      short: peerId.slice(-8),
      addrs: (Array.isArray(e.addrs) ? e.addrs : []).map(addr).filter(Boolean).slice(0, 4),
      sources,
      sourceLabels: [...new Set(sources.map((x) => SOURCE_LABEL[x]))],
      connected: e.connected === true,
      reservedHere: e.reservedHere === true,
      verified: e.verified === true,
      latencyMs: int(e.latencyMs, 600000),
      lastSeen: int(e.lastSeen, 1e15),
      health: HEALTH.has(e.health) ? e.health : "unreachable",
    };
  }).filter(Boolean);
  const r = j.resilience && typeof j.resilience === "object" ? j.resilience : {};
  const generatedAt = str(j.generatedAt, 40);
  const t = Date.parse(generatedAt || "");
  return {
    available: true,
    generatedAt,
    stale: !Number.isFinite(t) || now - t > staleMs,
    self: {
      peerId: peer(s.peerId),
      autonat: AUTONAT.has(s.autonat) ? s.autonat : "not-confirmed",
      reachableAddrs: (Array.isArray(s.reachableAddrs) ? s.reachableAddrs : []).map(addr).filter(Boolean).slice(0, 8),
      autoRelay: AUTORELAY.has(s.autoRelay) ? s.autoRelay : "standby",
      relayActive: s.relayActive === true,
      explicitRelay: s.explicitRelay === true,
      reservations: { active: int(rs.active, 10000) ?? 0, role: rs.role === "server" ? "server" : "client", cap: int(rs.cap, 10000), reservedOn: (Array.isArray(rs.reservedOn) ? rs.reservedOn : []).map((x) => str(x, 16)).filter(Boolean).slice(0, 8) },
      caps: { maxReservations: int(caps.maxReservations, 10000), maxRelayedConns: int(caps.maxRelayedConns, 10000), dataLimitMb: int(caps.dataLimitMb, 100000), durationMin: int(caps.durationMin, 100000), peerHopBurst: int(caps.peerHopBurst, 100000), peerHopsPerMin: int(caps.peerHopsPerMin, 100000) },
      connectedPeers: int(s.connectedPeers, 100000) ?? 0,
    },
    relays,
    resilience: {
      level: LEVELS.has(r.level) ? r.level : "offline",
      message: str(r.message, 300) || "",
      reachable: int(r.reachable, 10000) ?? 0,
      discoveredReachable: int(r.discoveredReachable, 10000) ?? 0,
      known: int(r.known, 10000) ?? relays.length,
    },
  };
}

function readRelayHealth(env = process.env, opts = {}) {
  const file = healthFile(env);
  const empty = (reason) => ({ available: false, reason, self: null, relays: [], resilience: { level: "unknown", message: reason, reachable: 0, discoveredReachable: 0, known: 0 } });
  let st;
  try { st = fs.lstatSync(file); } catch { return empty("No relay health snapshot yet: start the relay or node on this computer (it writes relay-health.json in its data dir, by default ~/.cod-node or the easy installer seller dir)."); }
  if (!st.isFile() || st.size > MAX_FILE) return empty("Relay health snapshot is not a regular file or is too large.");
  try {
    const out = shape(JSON.parse(fs.readFileSync(file, "utf8")), opts);
    return out || empty("Relay health snapshot has an unknown format.");
  } catch {
    return empty("Relay health snapshot could not be read.");
  }
}

// Self-contained page: inline CSS + JS, inline SVG drawn by the script, no external resources (CSP default-src 'none').
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Compute on Demand - Relay &amp; Network Health</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#0f1419;color:#e6e6e6}
header{padding:16px 24px;border-bottom:1px solid #26303a;display:flex;justify-content:space-between;align-items:center}
h1{font-size:20px;margin:0}h1 span{color:#8aa0b4;font-weight:normal}
main{padding:16px 24px;display:grid;gap:16px;grid-template-columns:1fr 1fr}
.card{background:#161d25;border:1px solid #26303a;border-radius:10px;padding:14px}
.wide{grid-column:1/-1}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:0}dt{color:#8aa0b4}dd{margin:0}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{text-align:left;padding:5px 8px;border-bottom:1px solid #26303a}
.pill{padding:4px 10px;border-radius:999px;font-size:13px;background:#26303a}
.offline{background:#5a1f1f}.single-relay{background:#6b4d12}.fallback-only{background:#4d4a12}.self-sustaining{background:#1d5a2e}
.ok{color:#5fd38a}.warn{color:#f0b44c}.bad{color:#f07070}
svg{width:100%;height:auto;max-height:460px}
</style></head>
<body>
<header><h1>Compute on Demand <span>Relay &amp; Network Health Map</span></h1><a id="nodeDash" style="color:#9cc4ee" hidden>Node dashboard (default port 8787)</a><div id="resilience" class="pill">loading...</div></header>
<main>
<section class="card"><h2>This node</h2><dl id="self"></dl></section>
<section class="card"><h2>Network resilience</h2><dl id="res"></dl><p id="msg"></p></section>
<section class="card wide"><h2>Relay map</h2><svg id="map" viewBox="0 0 800 440" role="img" aria-label="Relay topology"></svg></section>
<section class="card wide"><h2>Known relays and bootstrap peers</h2><table id="list"><thead><tr><th>Peer</th><th>Source</th><th>Health</th><th>Latency</th><th>Last seen</th><th>Reserved here</th><th>Addresses</th></tr></thead><tbody></tbody></table></section>
</main>
<script>
(function(){
var NS="http://www.w3.org/2000/svg";
function el(t,a,txt){var e=document.createElementNS(NS,t);for(var k in a)e.setAttribute(k,a[k]);if(txt!=null)e.textContent=txt;return e;}
function dl(id,rows){var d=document.getElementById(id);d.textContent="";rows.forEach(function(r){var a=document.createElement("dt"),b=document.createElement("dd");a.textContent=r[0];b.textContent=r[1]==null?"-":String(r[1]);d.appendChild(a);d.appendChild(b);});}
function ago(t){if(!t)return "-";var s=Math.max(0,Math.round((Date.now()-t)/1000));return s<90?s+" s ago":Math.round(s/60)+" min ago";}
var COL={reachable:"#5fd38a","recently-seen":"#f0b44c",unreachable:"#f07070"};
function draw(h){
 var svg=document.getElementById("map");svg.textContent="";
 var cx=400,cy=220,R=160,n=h.relays.length;
 svg.appendChild(el("circle",{cx:cx,cy:cy,r:34,fill:h.self&&h.self.relayActive?"#2f7dd1":"#3a4654",stroke:"#9cc4ee","stroke-width":2}));
 svg.appendChild(el("text",{x:cx,y:cy+4,"text-anchor":"middle",fill:"#fff","font-size":12},"this node"));
 if(!n){svg.appendChild(el("text",{x:cx,y:cy+70,"text-anchor":"middle",fill:"#8aa0b4","font-size":13},"no known relays or bootstrap peers"));return;}
 h.relays.forEach(function(r,i){
  var a=-Math.PI/2+(2*Math.PI*i)/n,x=cx+R*Math.cos(a)*(n>1?1.6:1),y=cy+R*Math.sin(a);
  var dash=r.sources.indexOf("fallback")>=0&&r.sources.length===1?"6 4":"";
  svg.appendChild(el("line",{x1:cx,y1:cy,x2:x,y2:y,stroke:COL[r.health]||"#888","stroke-width":r.reservedHere?4:2,"stroke-dasharray":dash,opacity:r.health==="unreachable"?0.45:1}));
  var fill=r.sources.indexOf("onchain")>=0?"#7b5cd6":r.sources.indexOf("fallback")>=0?"#c98a2b":"#2e8b8b";
  svg.appendChild(el("circle",{cx:x,cy:y,r:22,fill:fill,stroke:COL[r.health]||"#888","stroke-width":3}));
  svg.appendChild(el("text",{x:x,y:y+4,"text-anchor":"middle",fill:"#fff","font-size":11},r.short));
  svg.appendChild(el("text",{x:x,y:y+38,"text-anchor":"middle",fill:"#8aa0b4","font-size":10},(r.sourceLabels.join(", "))+(r.latencyMs!=null?" | "+r.latencyMs+" ms":"")));
 });
}
function render(h){
 var pill=document.getElementById("resilience");
 pill.className="pill "+(h.resilience&&h.resilience.level||"");
 pill.textContent=h.available?(h.resilience.level+(h.stale?" (stale)":"")):"no data";
 var s=h.self;
 if(s){var rv=s.reservations;dl("self",[["Peer",s.peerId],["AutoNAT reachability",s.autonat],["Auto-relay",s.autoRelay],["Relay active",s.relayActive?"yes":"no"],[rv.role==="server"?"Reservations served / cap":"Reservations held / target",rv.active+" / "+(rv.cap==null?"-":rv.cap)],["Reserved on",rv.reservedOn.join(", ")||"-"],["Per relayed connection cap",(s.caps.dataLimitMb==null?"-":s.caps.dataLimitMb+" MiB")+" / "+(s.caps.durationMin==null?"-":s.caps.durationMin+" min")],["Per-peer hop limit",(s.caps.peerHopBurst==null?"-":s.caps.peerHopBurst+" burst, "+s.caps.peerHopsPerMin+"/min")],["Connected peers",s.connectedPeers],["Snapshot",h.generatedAt]]);}
 else dl("self",[["Status",h.reason||"unavailable"]]);
 dl("res",[["Level",h.resilience.level],["Reachable relays",h.resilience.reachable],["Discovered reachable",h.resilience.discoveredReachable],["Known relays",h.resilience.known]]);
 document.getElementById("msg").textContent=h.resilience.message||"";
 draw(h.available?h:{relays:[],self:null});
 var tb=document.querySelector("#list tbody");tb.textContent="";
 h.relays.forEach(function(r){var tr=document.createElement("tr");[r.short,r.sourceLabels.join(", "),r.health,r.latencyMs==null?"-":r.latencyMs+" ms",ago(r.lastSeen),r.reservedHere?"yes":"no",r.addrs.join(" ")].forEach(function(v,i){var td=document.createElement("td");td.textContent=v;if(i===2)td.className=r.health==="reachable"?"ok":r.health==="recently-seen"?"warn":"bad";tr.appendChild(td);});tb.appendChild(tr);});
}
function load(){fetch("/api/v1/relay-health",{cache:"no-store"}).then(function(r){return r.json();}).then(render).catch(function(){});}
(function(){var a=document.getElementById("nodeDash");if(!a)return;var u=new URL(location.href);u.port="8787";u.pathname="/";u.search="";u.hash="relay-health";a.setAttribute("href",u.href);a.hidden=false;})();
load();setInterval(load,5000);
})();
</script>
</body></html>`;

module.exports = { readRelayHealth, healthFile, healthCandidates, shape, PAGE };
