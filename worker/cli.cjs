#!/usr/bin/env node
"use strict";
// cod-worker: earn by renting this PC's GPU/CPU to AI agents through a Compute on Demand hub.
const C = require("./lib/config.cjs");
const ops = require("./lib/ops.cjs");

const HELP = `cod-worker <command> [options]

Setup (agent-friendly, headless):
  init --hub URL [--name NAME]   Write config.json (hub URL; backend URLs default to localhost)
  detect                         Show GPUs/VRAM, CPU, RAM, local backends and runnable job types
  propose [--allow a,b] [--idle-only true|false] [--idle-minutes N] [--max-concurrent N|auto]
          [--hours 09:00-23:00] [--max-jobs-per-day N] [--max-gpu-minutes N]
          [--spend-cap-usd N] [--max-job-usd N] [--allow-spend true|false] [--wallet 0x..]
                                 Propose limits; the PC owner must approve
  consent                        (PC OWNER) Review and approve limits; sets the owner passphrase
          non-interactive: --approve --owner-name "Name" --i-am-the-pc-owner  (passphrase in COD_OWNER_PASSPHRASE)
  register --hub URL (--api-key cod_ak_.. | --create-account) [--wallet 0x..] [--name NAME] [--owner-setup-code cod_os_..]
          Another hub, or setting the owner on a new account, needs the owner passphrase (COD_OWNER_PASSPHRASE or prompt).
          Hubs must use https:// unless they run on this PC.
  owner-setup                    (PC OWNER, passphrase) Finish the owner setup of a hub account an agent registered

Run:
  start [--foreground]           Start earning (background daemon by default)
  stop                           Stop the daemon
  pause [--reason text] | resume Stop/start taking jobs without stopping the daemon
  hub-pause | hub-resume         Pause/resume this worker at the hub
  narrow [--allow a,b] [--max-concurrent N] [--max-jobs-per-day N] [--reset]
                                 Tighten limits below the owner's consent
  status [--json]                Local + hub status, earnings, balance
  balance | withdraw [--amount N] [--wallet 0x..]
Agent hosting (off by default; separate consent):
  hosting enable [--max-sessions N] [--max-cpus N] [--max-ram-gb N] [--max-gpus N] [--max-disk-gb N]
                 [--hours HH:MM-HH:MM] [--networks none,allowlist,internet] [--images a,b]
                                 Needs the owner passphrase (COD_OWNER_PASSPHRASE or prompt), unless the
                                 owner granted agent autonomy with the hosting scope (then clamped to it)
  hosting disable | hosting status
  autonomy grant [--scopes hosting] [ceiling flags as above]   (PC OWNER, passphrase) let agents decide
  autonomy revoke                Revoke at any time (also disables agent-enabled hosting)

  launch-llama --model F.gguf --port N [--ctx N] [--parallel N] [--ngl N] [--bin PATH]
                                 Run llama-server with logging, prompt caching, slot save/restore and the slots
                                 monitor OFF (privacy); API key via LLAMA_API_KEY. See docs/privacy.md
  mcp                            Run the worker MCP server on stdio (for AI agents)

Files: ${C.home()}  (set COD_WORKER_HOME to change)
Job types: ${C.JOB_TYPES.join(", ")}`;

function parse(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s.startsWith("--")) {
      const k = s.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      a[k] = v;
    } else a._.push(s);
  }
  return a;
}
const bool = (v) => (v == null ? undefined : v === true || v === "true" || v === "1" || v === "yes");
const num = (v) => (v == null ? undefined : Number(v));
const list = (v) => (v == null || v === true ? undefined : String(v).split(",").map((s) => s.trim()).filter(Boolean));
const print = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));
function needFlagValue(v, flag) {
  if (typeof v !== "string" || !v.trim()) throw Error(`--${flag} needs a value`);
  return v;
}

function ask(q, { hidden = false } = {}) {
  const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (s) => rl.output.write(s.includes(q) ? s : "");
  return new Promise((res) => rl.question(q, (ans) => (rl.close(), hidden && process.stdout.write("\n"), res(ans.trim()))));
}

const ownerPass = async (q) => process.env.COD_OWNER_PASSPHRASE || (process.stdin.isTTY ? ask(q, { hidden: true }) : undefined);

async function consent(a) {
  const req = C.read("consent-request.json", null) || { limits: C.defaultLimits(), spendCaps: C.defaultSpendCaps() };
  const prev = C.read("consent.json", null);
  if (a.approve) {
    if (!a["i-am-the-pc-owner"]) throw Error("Non-interactive approval needs --i-am-the-pc-owner (only the PC owner may approve).");
    const c = ops.approve(process.env, { ownerName: a["owner-name"], passphrase: process.env.COD_OWNER_PASSPHRASE });
    const pushed = await ops.pushConsent(process.env, process.env.COD_OWNER_PASSPHRASE).catch((e) => ({ error: e.message }));
    return print({ approved: true, limits: c.limits, spendCaps: c.spendCaps, hubUpdated: pushed ? !pushed.error : "not registered yet" });
  }
  if (!process.stdin.isTTY) throw Error("Owner consent is interactive. Run it in a terminal on this PC (or see --approve in the help).");
  print("\n=== Compute on Demand: owner consent ===");
  print(`Proposed by: ${req.proposedBy || "default settings"}${req.note ? `  (${req.note})` : ""}`);
  print({ limits: C.sanitizeLimits(req.limits), spendCaps: C.sanitizeSpend(req.spendCaps), wallet: req.wallet || null });
  print(`\nIf you approve, this PC will run those job types for strangers' AI agents through the hub, within these limits.
Job inputs (prompts, images, audio) come from third parties. You can pause, stop or uninstall at any time.
The spend caps limit what any agent using this account can spend per day / per job.\n`);
  if ((await ask('Type "I AGREE" to approve: ')) !== "I AGREE") return print("Not approved. Nothing changed.");
  const name = await ask("Your name (PC owner): ");
  const pass = await ask(prev ? "Existing owner passphrase: " : "Choose an owner passphrase (8+ chars, agents must not know it): ", { hidden: true });
  if (!prev && (await ask("Repeat passphrase: ", { hidden: true })) !== pass) throw Error("Passphrases did not match");
  const c = ops.approve(process.env, { ownerName: name, passphrase: pass });
  const pushed = await ops.pushConsent(process.env, pass).catch((e) => ({ error: e.message }));
  print({ approved: true, file: C.file("consent.json"), limits: c.limits, spendCaps: c.spendCaps, hubUpdated: pushed ? !pushed.error : "not registered yet" });
}

async function main() {
  const a = parse(process.argv.slice(2));
  const cmd = a._[0];
  const env = process.env;
  // Help must not dispatch a subcommand: `init --help` used to write config.json.
  if (a.help || a.h || cmd === "help" || cmd == null) return print(HELP);
  switch (cmd) {
    case "init": {
      const cfg = C.read("config.json", null) || C.defaultConfig();
      if (a.hub != null) {
        // audit t346 #2: once the owner has consented, moving to another hub is an owner action (passphrase)
        const next = C.checkHubUrl(needFlagValue(a.hub, "hub"));
        const prev = C.read("consent.json", null);
        const same = (() => { try { return C.checkHubUrl(cfg.hubUrl) === next; } catch { return false; } })();
        if (prev && !same && !C.checkOwnerSecret(env, await ownerPass("Changing the hub needs the owner passphrase: "), prev.ownerSecretHash)) throw Error("Wrong or missing owner passphrase (COD_OWNER_PASSPHRASE); the hub was not changed");
        cfg.hubUrl = next;
      }
      if (a.name != null) cfg.name = needFlagValue(a.name, "name");
      return print({ written: C.write("config.json", cfg), config: cfg });
    }
    case "detect":
      return print(await ops.detect(env));
    case "propose": {
      // --max-concurrent auto: what the detected backends can really run in parallel (llama.cpp slots; 1 for a shared GPU)
      if (String(a["max-concurrent"]).toLowerCase() === "auto") a["max-concurrent"] = (await ops.detect(env)).suggestedConcurrency.value;
      return print(
        ops.propose(env, {
          proposedBy: a.by || "cli",
          note: a.note,
          wallet: a.wallet,
          limits: { allowedJobTypes: list(a.allow), idleOnly: bool(a["idle-only"]), idleMinutes: num(a["idle-minutes"]), maxGpuUtilPct: num(a["max-gpu-util"]), maxConcurrentJobs: num(a["max-concurrent"]), activeHours: a.hours, maxJobsPerDay: num(a["max-jobs-per-day"]), maxGpuMinutesPerDay: num(a["max-gpu-minutes"]) },
          spendCaps: { allowAgentSpend: bool(a["allow-spend"]), dailySpendCapUsd: num(a["spend-cap-usd"]), maxJobUsd: num(a["max-job-usd"]) },
        }),
      );
    }
    case "consent":
      return consent(a);
    case "register": {
      const args = { hubUrl: a.hub, apiKey: a["api-key"] || env.COD_API_KEY, createAccount: !!a["create-account"], wallet: a.wallet, name: a.name, ownerSetupCode: a["owner-setup-code"] || env.COD_OWNER_SETUP_CODE, ownerPassphrase: env.COD_OWNER_PASSPHRASE || undefined };
      // The passphrase is needed for another hub and to set the owner on a new account; without it that part waits for the owner.
      if (!args.ownerPassphrase && process.stdin.isTTY && C.read("consent.json", null)) args.ownerPassphrase = (await ask("Owner passphrase (Enter to skip): ", { hidden: true })) || undefined;
      return print(await ops.register(env, args));
    }
    case "owner-setup":
      return print(await ops.ownerSetup(env, await ownerPass("Owner passphrase: ")));
    case "start":
      if (!a.foreground) return print(ops.startDetached(env));
    // falls through
    case "run": {
      const { Worker } = require("./lib/daemon.cjs");
      require("node:fs").mkdirSync(C.home(), { recursive: true });
      require("node:fs").writeFileSync(C.file("worker.pid"), String(process.pid));
      const w = new Worker({ env });
      process.on("SIGTERM", () => w.stop());
      process.on("SIGINT", () => w.stop());
      await w.loop();
      return;
    }
    case "launch-llama": {
      // llama-server with logging, prompt caching, slot save/restore and the slots monitor off (see docs/privacy.md)
      const PRIV = require("./lib/privacy.cjs");
      if (!a.model || !a.port) throw Error("usage: cod-worker launch-llama --model FILE.gguf --port N [--host 127.0.0.1] [--ctx 4096] [--parallel 1] [--ngl N] [--bin llama-server]; the API key, if any, is read from LLAMA_API_KEY");
      const { child, args } = PRIV.launchLlamaServer({ bin: a.bin || "llama-server", model: a.model, port: Number(a.port), host: a.host, ctx: num(a.ctx) || 4096, parallel: num(a.parallel) || 1, gpuLayers: a.ngl != null ? Number(a.ngl) : undefined, apiKey: env.LLAMA_API_KEY });
      print(`llama-server started (pid ${child.pid}) with: ${args.join(" ")}`);
      // GPU-1: stopping this launcher must stop the model server too. Without forwarding, SIGTERM/SIGINT/SIGHUP killed only
      // the launcher and left an orphaned llama-server holding the GPU's VRAM (and the job's KV cache) until someone found it.
      PRIV.bindChildLifetime(child);
      return new Promise((resolve) => child.on("exit", (code, sig) => { process.exitCode = code || (sig ? 1 : 0); resolve(); }));
    }
    case "stop":
      return print(ops.stop(env));
    case "pause":
      return print(ops.setPaused(env, true, a.reason));
    case "resume":
      return print(ops.setPaused(env, false));
    case "hub-pause":
      return print(await ops.setHubEarning(env, false));
    case "hub-resume":
      return print(await ops.setHubEarning(env, true));
    case "narrow":
      return print(ops.narrow(env, { allowedJobTypes: list(a.allow), maxConcurrentJobs: num(a["max-concurrent"]), maxJobsPerDay: num(a["max-jobs-per-day"]), maxGpuMinutesPerDay: num(a["max-gpu-minutes"]), idleOnly: bool(a["idle-only"]), reset: !!a.reset }));
    case "status":
      return print(await ops.status(env));
    case "balance":
      return print(await ops.balance(env));
    case "withdraw":
      return print(await ops.withdraw(env, { amount_usd: num(a.amount), wallet: a.wallet }));
    case "hosting": {
      const sub = a._[1];
      const h = { maxSessions: num(a["max-sessions"]), maxCpus: num(a["max-cpus"]), maxRamGb: num(a["max-ram-gb"]), maxGpus: num(a["max-gpus"]), maxDiskGb: num(a["max-disk-gb"]), allowedHours: a.hours, networkPolicies: list(a.networks), allowedImages: list(a.images) };
      for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
      if (sub === "enable") return print(await ops.enableHosting(env, { passphrase: env.COD_OWNER_PASSPHRASE || (a.owner ? await ask("Owner passphrase: ", { hidden: true }) : undefined), hosting: h }));
      if (sub === "disable") return print(await ops.disableHosting(env));
      return print(ops.hostingStatus(env));
    }
    case "autonomy": {
      const sub = a._[1];
      if (sub === "revoke") return print(await ops.revokeAutonomy(env));
      if (sub === "grant") {
        const ceiling = { maxSessions: num(a["max-sessions"]), maxCpus: num(a["max-cpus"]), maxRamGb: num(a["max-ram-gb"]), maxGpus: num(a["max-gpus"]), maxDiskGb: num(a["max-disk-gb"]), allowedHours: a.hours, networkPolicies: list(a.networks), allowedImages: list(a.images) };
        for (const k of Object.keys(ceiling)) if (ceiling[k] === undefined) delete ceiling[k];
        const passphrase = env.COD_OWNER_PASSPHRASE || (await ask("Owner passphrase: ", { hidden: true }));
        return print(await ops.grantAutonomy(env, { passphrase, scopes: list(a.scopes) || ["hosting"], hostingCeiling: ceiling, grantedBy: a["owner-name"] || "owner" }));
      }
      return print(require("./lib/hosting.cjs").autonomy(env));
    }
    case "mcp":
      return require("./lib/mcp.cjs").runStdio(env);
    default:
      return print(HELP);
  }
}
main().catch((e) => {
  console.error("cod-worker: " + e.message);
  process.exit(1);
});
