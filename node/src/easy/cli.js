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
import { layout, network } from "./paths.js";
import * as SC from "./seller-control.js";
import * as SU from "./setup.js";

const [cmd, ...rest] = process.argv.slice(2);
const has = (f) => rest.includes(f);
const print = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

async function main() {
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
    case "seller": {
      const { runSeller } = await import("./seller.js");
      const code = await runSeller();
      process.exit(code || 0);
    }
    case "status": {
      const s = SC.status(L);
      if (has("--json")) return print(s);
      const gNote = s.gaming && s.gaming.enabled ? `\nGaming mode: ${s.gaming.state}${s.gaming.paused && s.gaming.reason ? ` (${s.gaming.reason})` : ""}${s.gaming.parkedModels && s.gaming.parkedModels.length ? ` · parked: ${s.gaming.parkedModels.join(", ")}` : ""}` : "";
      return print(`Seller: ${s.state}${s.modelsOffered.length ? ` (offering ${s.modelsOffered.join(", ")})` : ""}${gNote}${s.lastError ? `\nLast error: ${s.lastError}` : ""}${s.note ? `\n${s.note}` : ""}` + (s.updates && s.updates.pending ? "\nUpdate: release v" + s.updates.pendingVersion + " is waiting for the owner (approve or decline it in Start menu > Compute on Demand Setup)." : ""));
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
      print(
        "usage: cli.js setup | mcp | seller | status [--json] | start | stop | pause | resume | gaming [status|on|off] | connect | disconnect | mcp-entry"
      );
      process.exit(cmd ? 1 : 0);
  }
}
main().catch((e) => {
  console.error("compute-on-demand: " + e.message);
  process.exit(1);
});
