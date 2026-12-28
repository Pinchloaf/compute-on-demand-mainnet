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

const USAGE = "usage: cli.js setup | mcp | seller | status [--json] | start | stop | pause | resume | enable | connect | disconnect | mcp-entry";
const [cmd, ...rest] = process.argv.slice(2);
const has = (f) => rest.includes(f);
const print = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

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
      return print(`Seller: ${s.state}${s.modelsOffered.length ? ` (offering ${s.modelsOffered.join(", ")})` : ""}${s.lastError ? `\nLast error: ${s.lastError}` : ""}${s.note ? `\n${s.note}` : ""}` + upd);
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
  console.error("compute-on-demand: " + e.message);
  process.exit(1);
});
