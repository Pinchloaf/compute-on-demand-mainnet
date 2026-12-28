// Read-only Relay & Network Health panel of the node dashboard. Same content as the Hub /relay-health page.
(function(){
var NS="http://www.w3.org/2000/svg";
function el(t,a,txt){var e=document.createElementNS(NS,t);for(var k in a)e.setAttribute(k,a[k]);if(txt!=null)e.textContent=txt;return e;}
function dl(id,rows){var d=document.getElementById(id);d.textContent="";rows.forEach(function(r){var a=document.createElement("dt"),b=document.createElement("dd");a.textContent=r[0];b.textContent=r[1]==null?"-":String(r[1]);d.appendChild(a);d.appendChild(b);});}
function ago(t){if(!t)return "-";var s=Math.max(0,Math.round((Date.now()-t)/1000));return s<90?s+" s ago":Math.round(s/60)+" min ago";}
var COL={reachable:"#5fd38a","recently-seen":"#f0b44c",unreachable:"#f07070"};
function draw(h){
 var svg=document.getElementById("rh-map");svg.textContent="";
 var cx=400,cy=220,R=160,n=h.relays.length;
 svg.appendChild(el("circle",{cx:cx,cy:cy,r:34,fill:h.self&&h.self.relayActive?"#2f7dd1":"#3a4654",stroke:"#9cc4ee","stroke-width":2}));
 svg.appendChild(el("text",{x:cx,y:cy+4,"text-anchor":"middle",fill:"#fff","font-size":12},"this node"));
 if(!n){svg.appendChild(el("text",{x:cx,y:cy+70,"text-anchor":"middle",fill:"#8aa0b4","font-size":13},"no known relays or bootstrap peers"));return;}
 if(n>12){
  // Many relays: draw smaller nodes on three rings, reachable relays first; details are in the table below.
  var rank={reachable:0,"recently-seen":1,unreachable:2};
  var sorted=h.relays.slice().sort(function(a,b){return (rank[a.health]||0)-(rank[b.health]||0);});
  var rings=n>32?3:2;
  sorted.forEach(function(r,i){
   var ring=i%rings,count=Math.ceil((n-ring)/rings),j=Math.floor(i/rings);
   var a=-Math.PI/2+(2*Math.PI*j)/count+ring*0.12;
   var rx=rings===2?[150,320][ring]:[120,235,350][ring];
   var ry=rings===2?[105,190][ring]:[80,140,200][ring];
   var x=cx+rx*Math.cos(a),y=cy+ry*Math.sin(a);
   var dash=r.sources.indexOf("fallback")>=0&&r.sources.length===1?"6 4":"";
   svg.appendChild(el("line",{x1:cx,y1:cy,x2:x,y2:y,stroke:COL[r.health]||"#888","stroke-width":r.reservedHere?3:1,"stroke-dasharray":dash,opacity:r.health==="unreachable"?0.3:0.8}));
  });
  sorted.forEach(function(r,i){
   var ring=i%rings,count=Math.ceil((n-ring)/rings),j=Math.floor(i/rings);
   var a=-Math.PI/2+(2*Math.PI*j)/count+ring*0.12;
   var rx=rings===2?[150,320][ring]:[120,235,350][ring];
   var ry=rings===2?[105,190][ring]:[80,140,200][ring];
   var x=cx+rx*Math.cos(a),y=cy+ry*Math.sin(a);
   var fill=r.sources.indexOf("onchain")>=0?"#7b5cd6":r.sources.indexOf("fallback")>=0?"#c98a2b":"#2e8b8b";
   var c=el("circle",{cx:x,cy:y,r:9,fill:fill,stroke:COL[r.health]||"#888","stroke-width":3});
   c.appendChild(el("title",{},r.short+" | "+r.sourceLabels.join(", ")+" | "+r.health+(r.latencyMs!=null?" | "+r.latencyMs+" ms":"")));
   svg.appendChild(c);
  });
  return;
 }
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
var lastSig=null;
function render(h){
 var sig=JSON.stringify(h);
 if(sig===lastSig)return;
 lastSig=sig;
 var pill=document.getElementById("rh-status");
 var lv=h.resilience&&h.resilience.level;pill.className="pill "+(!h.available?"":h.stale?"warn":lv==="self-sustaining"?"ok":lv==="offline"?"bad":"warn");
 pill.textContent=h.available?(h.resilience.level+(h.stale?" (stale)":"")):"no data";
 var s=h.self;
 if(s){var rv=s.reservations;dl("rh-self",[["Peer",s.peerId],["AutoNAT reachability",s.autonat],["Auto-relay",s.autoRelay],["Relay active",s.relayActive?"yes":"no"],[rv.role==="server"?"Reservations served / cap":"Reservations held / target",rv.active+" / "+(rv.cap==null?"-":rv.cap)],["Reserved on",rv.reservedOn.join(", ")||"-"],["Per relayed connection cap",(s.caps.dataLimitMb==null?"-":s.caps.dataLimitMb+" MiB")+" / "+(s.caps.durationMin==null?"-":s.caps.durationMin+" min")],["Per-peer hop limit",(s.caps.peerHopBurst==null?"-":s.caps.peerHopBurst+" burst, "+s.caps.peerHopsPerMin+"/min")],["Connected peers",s.connectedPeers],["Snapshot",h.generatedAt]]);}
 else dl("rh-self",[["Status",h.reason||"unavailable"]]);
 dl("rh-res",[["Level",h.resilience.level],["Reachable relays",h.resilience.reachable],["Discovered reachable",h.resilience.discoveredReachable],["Known relays",h.resilience.known]]);
 document.getElementById("rh-msg").textContent=h.resilience.message||"";
 draw(h.available?h:{relays:[],self:null});
 var tb=document.getElementById("rh-list");tb.textContent="";
 var hr=document.createElement("tr");["peer","source","health","latency","last seen","reserved here","addresses"].forEach(function(v){var th=document.createElement("th");th.textContent=v;hr.appendChild(th);});tb.appendChild(hr);
 h.relays.forEach(function(r){var tr=document.createElement("tr");[r.short,r.sourceLabels.join(", "),r.health,r.latencyMs==null?"-":r.latencyMs+" ms",ago(r.lastSeen),r.reservedHere?"yes":"no",r.addrs.join(" ")].forEach(function(v,i){var td=document.createElement("td");td.textContent=v==null?"-":String(v);if(i===2)td.className=r.health==="reachable"?"yes":r.health==="recently-seen"?"rh-warn":"no";tr.appendChild(td);});tb.appendChild(tr);});
}
var seq=0,applied=0;
function load(){
 var n=++seq;
 fetch("/api/v1/relay-health",{cache:"no-store"}).then(function(r){if(!r.ok)throw new Error("relay health unavailable");return r.json();}).then(function(h){if(n<applied)return;applied=n;render(h);}).catch(function(){var p=document.getElementById("rh-status");p.textContent="relay health unavailable";p.className="pill bad";lastSig=null;});
}
document.querySelectorAll(".local-peer-link").forEach(function(link){
 var u=new URL(location.href);u.port="8790";u.pathname="/relay-health";u.search="";u.hash="";
 link.setAttribute("href",u.href);link.hidden=false;
});
if(document.getElementById("rh-map")){load();setInterval(load,5000);}
})();
