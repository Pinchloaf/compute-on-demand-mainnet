#!/usr/bin/env node
// Interactive/CLI helper to configure a multi-machine llama.cpp RPC cluster for Compute on Demand (testnet first).
// Writes supervisor cluster.json and merges backends.lmstudio.cluster into the provider's worker config.json.
// Usage:
//   node scripts/cluster/setup-cluster.mjs --workers 192.168.1.50:50052 --model /path/to/model.gguf \
//     --llama-server /path/to/llama-server --local-gpus 12,12 --out cluster.json [--config ~/.cod-worker/config.json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const CL = req("../../worker/lib/cluster.cjs");

export function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) continue;
    const key = k.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith("--")) { out[key] = true; } else { out[key] = next; i++; }
  }
  return out;
}

/** Write cluster.json and (when configPath is given) merge backends.lmstudio into worker config.json atomically. */
export function writeClusterSetup({
  outPath,
  configPath = null,
  workers,
  llamaServer,
  model,
  alias = "cluster-model",
  port = 8082,
  ctx = 8192,
  parallel = 1,
  localGpusGb = [],
  workerGpusGb = [],
  label = "LAN / Tailscale cluster",
  expectedTokensPerSec = 7,
  expectedPromptTokensPerSec = 40,
  jobTimeLimitSec = 120,
  thinking = "auto",
  apiKey = "",
  statusFile = "",
} = {}) {
  const built = CL.buildClusterFiles({
    workers, llamaServer, model, alias, port, ctx, parallel,
    localGpusGb, workerGpusGb, label, expectedTokensPerSec,
    expectedPromptTokensPerSec, jobTimeLimitSec, thinking, apiKey, statusFile,
  });
  const writeAtomic = (f, obj) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, f);
  };
  if (outPath) writeAtomic(outPath, built.clusterJson);
  if (configPath) {
    let cur = {};
    try { cur = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch { cur = {}; }
    const next = {
      ...cur,
      backends: {
        ...(cur.backends || {}),
        lmstudio: {
          ...((cur.backends && cur.backends.lmstudio) || {}),
          ...built.lmstudioPatch,
        },
      },
    };
    writeAtomic(configPath, next);
  }
  const first = built.workers[0];
  const [host, wport] = first.split(":");
  return {
    ...built,
    outPath: outPath || null,
    configPath: configPath || null,
    workerCommands: {
      windows: `.\\scripts\\cluster\\start-rpc-worker.ps1 -RpcBin "<path-to-ggml-rpc-server.exe>" -RpcHost "${host}" -RpcPort ${wport} -Supervise`,
      linux: `RPC_BIN="<path-to-ggml-rpc-server>" RPC_HOST="${host}" RPC_PORT="${wport}" ./scripts/cluster/start-rpc-worker.sh --supervise`,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const a = parseCliArgs(process.argv.slice(2));
  if (a.help || !a.workers) {
    console.error("usage: node scripts/cluster/setup-cluster.mjs --workers <ip:port,...> --model <path.gguf> --llama-server <path> [--local-gpus 12,12] [--port 8082] [--out cluster.json] [--config path/to/config.json] [--thinking off|auto]");
    process.exit(a.help ? 0 : 2);
  }
  const numList = (s) => (s ? String(s).split(/[\s,]+/).map(Number).filter((n) => n > 0) : []);
  const res = writeClusterSetup({
    outPath: a.out || "cluster.json",
    configPath: a.config || null,
    workers: a.workers,
    llamaServer: a["llama-server"] || a.llamaServer || "llama-server",
    model: a.model || "",
    alias: a.alias || "cluster-model",
    port: Number(a.port) || 8082,
    ctx: Number(a.ctx) || 8192,
    parallel: Number(a.parallel) || 1,
    localGpusGb: numList(a["local-gpus"] || a.localGpus),
    workerGpusGb: numList(a["worker-gpus"] || a.workerGpus),
    label: a.label || "LAN / Tailscale cluster",
    expectedTokensPerSec: Number(a.tps) || 7,
    expectedPromptTokensPerSec: Number(a.pp) || 40,
    jobTimeLimitSec: Number(a["time-limit"]) || 120,
    thinking: a.thinking === "off" ? "off" : "auto",
  });
  console.log(JSON.stringify({ outPath: res.outPath, configPath: res.configPath, workers: res.workers, tensorSplit: res.tensorSplit, splitNote: res.splitNote, workerCommands: res.workerCommands }, null, 2));
}
