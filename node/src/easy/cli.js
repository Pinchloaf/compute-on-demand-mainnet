#!/usr/bin/env node
// Compute on Demand, easy installer entry point (what the Start-menu shortcuts, the login launcher and LM Studio run).
//   setup [--no-browser]   open the setup wizard (local web page on 127.0.0.1)
//   mcp                    MCP server for LM Studio: buyer tools + seller controls (one mcp.json entry)
//   seller                 background seller (started at login; waits for LM Studio, re-probes models)
//   status [--json]        seller status
//   start | stop | pause | resume | enable   seller controls (enable = clear stop/pause only, for the tray) (same as the chat tools and the tray)
//   connect | disconnect   add / remove the compute-on-demand entry in LM Studio's mcp.json
//   mcp-entry              print the entry the setup writes into mcp.json
// Data: COD_EASY_HOME (default ~/.compute-on-demand). Base Sepolia testnet, unless this is the reviewed mainnet release
// (network.json "releaseChannel": "mainnet", Base mainnet 8453).

import { printReadable, declineText } from "../decline-text.js";

const USAGE = "usage: cli.js setup | mcp | proxy [--port 4141] [--show-token] [--openclaw-config] | seller | status [--json] | start | stop | pause | resume | enable | gaming [status|on|off] | connect | disconnect | mcp-entry";
const [cmd, ...rest] = process.argv.slice(2);
const has = (f) => rest.includes(f);
const print = printReadable;

async function main() {
  // Print usage before loading setup/wallet modules so `cli.js` with no args works on a fresh checkout.
  if (!cmd) {
    print(USAGE);
    return;
  }
  const { layout, network } = await import("./paths.js");
  const SC = await import("./seller-control.js");
  const SU = await import("./setup.js");
  const { formatReleaseVersion } = await import("./updates.js");
  const L = layout();
  switch (cmd) {
    case "setup": {
      const { createWizard, openBrowser } = await import("./wizard.js");
      const w = createWizard();
      const url = await w.listen();
      print(`Compute on Demand setup is open in your browser. If it did not open, paste this address into the browser:\n  ${url}\nKeep this window open until you click Finish.`);
      if (!has("--no-browser")) openBrowser(url);
      await w.untilDone();
      await w.close();
      return;
    }
    case "mcp": {
      const { runCombined } = await import("./mcp-combined.js");
      return runCombined();
    }
    case "proxy": {
      const path = await import("node:path");
      const { createOpenAiProxy, loadOrCreateProxyToken, openclawConfigSnippet } = await import("./proxy.js");
      const { buyerEnv } = await import("./paths.js");
      const { Runtime } = await import("../context.js");
      const argVal = (flag, dflt) => {
        const i = rest.indexOf(flag);
        return i >= 0 && rest[i + 1] != null ? rest[i + 1] : dflt;
      };
      const port = Number(argVal("--port", 4141));
      const host = String(argVal("--host", "127.0.0.1"));
      const tokenFile = path.default.join(L.data, "proxy-token");
      if (has("--show-token")) {
        print(loadOrCreateProxyToken(tokenFile));
        return;
      }
      if (has("--openclaw-config")) {
        const snip = openclawConfigSnippet({ port, host });
        print("=== ~/.openclaw/openclaw.json ===\n" + JSON.stringify(snip.config, null, 2) + "\n\n=== openclaw onboard ===\n" + snip.onboardCmd);
        return;
      }
      const net = network(L);
      const benv = await buyerEnv(L, net, process.env);
      const rt = new Runtime(benv);
      const buyer = await rt.buyer();
      const proxy = createOpenAiProxy({
        buyer,
        chainId: net.chainId,
        host,
        port,
        allowLan: has("--allow-lan"),
        tokenFile,
        spendFile: path.default.join(L.data, "proxy-spend.json"),
        ...(argVal("--max-req", null) != null ? { maxUsdPerRequest: Number(argVal("--max-req", null)) } : {}),
        ...(argVal("--max-hour", null) != null ? { maxUsdPerHour: Number(argVal("--max-hour", null)) } : {}),
        ...(argVal("--max-session", null) != null ? { maxUsdPerSession: Number(argVal("--max-session", null)) } : {}),
        ...(argVal("--min-params", null) != null ? { minToolParamsB: Number(argVal("--min-params", null)) } : {}),
        log: (m) => console.error(m),
      });
      const url = await proxy.listen();
      print(`Compute on Demand OpenAI proxy listening on ${url}/v1 (chain ${net.chainId}). Token file: ${tokenFile} (run 'compute-on-demand proxy --show-token' to view).`);
      const stop = async () => { await proxy.close(); process.exit(0); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      await new Promise(() => {});
    }
    case "seller": {
      const { runSeller } = await import("./seller.js");
      const code = await runSeller();
      process.exit(code || 0);
    }
    case "status": {
      const s = SC.status(L);
      if (has("--json")) return print(s);
      const pendingLabel = s.updates && s.updates.pendingVersion != null ? formatReleaseVersion(s.updates.pendingVersion) : "";
      const upd = s.updates && s.updates.pending ? (s.updates.ownerDecision === "decline" ? "\nUpdate: release v" + pendingLabel + " was declined by the owner and will not be installed." : s.updates.ownerDecision === "approve" ? "\nUpdate: release v" + pendingLabel + " was approved by the owner." : "\nUpdate: release v" + pendingLabel + " is waiting for the owner (approve or decline it in Start menu > Compute on Demand Setup).") : "";
      const gNote = s.gaming && s.gaming.enabled ? `\nGaming mode: ${s.gaming.state}${s.gaming.paused && s.gaming.reason ? ` (${s.gaming.reason})` : ""}${s.gaming.parkedModels && s.gaming.parkedModels.length ? ` · parked: ${s.gaming.parkedModels.join(", ")}` : ""}` : "";
      return print(`Seller: ${s.state}${s.modelsOffered.length ? ` (offering ${s.modelsOffered.join(", ")})` : ""}${gNote}${s.lastError ? `\nLast error: ${s.lastError}` : ""}${s.note ? `\n${s.note}` : ""}` + upd);
    }
    case "start":
      return print(SC.start(L));
    case "stop":
      return print(SC.stop(L));
    case "enable":
      return print(SC.enable(L));
    case "pause":
      return print(SC.pause(L, "paused by the owner"));
    case "resume":
      return print(SC.resume(L));
    case "gaming": {
      const sub = args[1] || "status";
      if (sub === "status") return print(SC.gamingStatus(L));
      if (sub === "off") return print(SC.setGaming(L, { enabled: false }));
      if (sub === "on") {
        const idleIdx = args.indexOf("--idle-min");
        const idleMin = idleIdx >= 0 ? Number(args[idleIdx + 1]) : undefined;
        const pauseWhileGaming = !has("--no-pause");
        return print(SC.setGaming(L, { enabled: true, pauseWhileGaming, ...(Number.isFinite(idleMin) ? { unloadAfterIdleMin: idleMin } : {}) }));
      }
      throw new Error("usage: cli.js gaming status | on [--idle-min N] [--no-pause] | off");
    }
    case "connect":
      return print(SU.connectLmStudio(L));
    case "disconnect":
      return print(SU.disconnectLmStudio(L));
    case "mcp-entry":
      network(L);
      return print({ mcpServers: { "compute-on-demand": SU.mcpEntryFor(L) } });
    default:
      print(USAGE);
      process.exit(1);
  }
}
main().catch((e) => {
  console.error("compute-on-demand: " + declineText(e.message));
  process.exit(1);
});
