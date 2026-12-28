"use strict";
// Provider-side privacy helpers (docs/privacy.md):
//  - minimalEnv(): the environment handed to anything the worker launches for a job (docker, a model server): an
//    ALLOWLIST of the few variables a process needs to start, never the worker's own environment, which can hold the
//    wallet passphrase, owner passphrase, RPC and LM Studio API keys, cloud credentials ...
//  - llamaServerArgs() / launchLlamaServer(): llama-server with logging, prompt caching, slot save/restore and the
//    slots monitor OFF, nothing written to disk, the API key passed through the environment (not argv, which `ps` shows).
//  - backendWarnings(): LM Studio and ComfyUI keep their own history; say so at startup (we never change their settings).
const { spawn } = require("node:child_process");
const os = require("node:os");

// Names a child process legitimately needs. Everything else is dropped (default deny).
const BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP",
  "SystemRoot", "SYSTEMROOT", "windir", "WINDIR", "ComSpec", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "NUMBER_OF_PROCESSORS", "OS"];
const DOCKER_ENV = ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_API_VERSION", "XDG_RUNTIME_DIR"];
// GPU selection is not a secret and a model server needs it.
const GPU_ENV = ["CUDA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES", "GGML_VK_VISIBLE_DEVICES", "LD_LIBRARY_PATH"];
const SECRETISH = /(KEY|TOKEN|SECRET|PASS|PWD|SEED|MNEMONIC|PRIVATE|AUTH|CREDENTIAL|COOKIE|SESSION)/i;

/** A fresh env object with only allowlisted variables from `src`, plus `extra` (explicit, caller-owned values). */
function minimalEnv(src = process.env, extra = {}, { docker = false, gpu = false, platform = process.platform } = {}) {
  const allow = new Set([...BASE_ENV, ...(docker ? DOCKER_ENV : []), ...(gpu ? GPU_ENV : [])]);
  const allowLc = platform === "win32" ? new Set([...allow].map((k) => k.toLowerCase())) : null;
  const out = {};
  for (const [k, v] of Object.entries(src || {})) {
    const allowed = allow.has(k) || (allowLc && allowLc.has(String(k).toLowerCase()));
    if (allowed && v != null && !SECRETISH.test(k)) out[k] = String(v);
  }
  return { ...out, ...extra };
}
/** child_process.spawn with the minimal environment (opts.env is treated as `extra`). */
function spawnMinimal(cmd, args, opts = {}, envOpts = {}) {
  const { env: extra, ...rest } = opts;
  return spawn(cmd, args, { ...rest, env: minimalEnv(process.env, extra || {}, envOpts) });
}

// llama-server flags that would bring logging / disk persistence of prompts back. Refused in `extra`.
const FORBIDDEN_LLAMA = [/^--log-file$/, /^--slot-save-path$/, /^--verbose(-prompt)?$/, /^-v$/, /^--log-verbosity$/, /^-lv$/, /^--verbosity$/, /^--log-enable$/, /^--cache-prompt$/, /^--slots$/, /^--props$/, /^--api-key$/, /^--api-key-file$/, /^--webui$/, /^--ui$/, /^--media-path$/, /^--cache-ram$/, /^--log-colors$/];
function llamaServerArgs({ model, host = "127.0.0.1", port, ctx = 4096, parallel = 1, gpuLayers, extra = [] } = {}) {
  if (!model) throw new Error("model path is required");
  if (!Number.isInteger(port) || port <= 0) throw new Error("port is required");
  for (const a of extra.map(String)) if (FORBIDDEN_LLAMA.some((re) => re.test(a.split("=")[0]))) throw new Error(`llama-server flag ${a} is refused: it re-enables prompt logging or persistence (privacy)`);
  return [
    "-m", String(model), "--host", String(host), "--port", String(port), "-c", String(ctx), "--parallel", String(parallel),
    ...(gpuLayers != null ? ["-ngl", String(gpuLayers)] : []),
    "--log-disable", // no log output at all (the request / prompt lines are part of it)
    "--no-slots", // no /slots monitor (it can show the prompt held by each slot)
    "--no-cache-prompt", "--cache-ram", "0", // no prompt cache: nothing from a finished job stays in the server's memory for the next request
    "--no-webui", // no built-in chat app (no browser-side history)
    ...extra.map(String),
  ];
}
/** Start llama-server hardened. The API key (if any) goes in the child's environment; stdout/stderr are discarded, so nothing is logged anywhere. */
function launchLlamaServer({ bin = "llama-server", apiKey, env = process.env, cwd = os.tmpdir(), ...o } = {}) {
  const args = llamaServerArgs(o);
  const childEnv = minimalEnv(env, apiKey ? { LLAMA_API_KEY: apiKey } : {}, { gpu: true });
  const child = spawn(bin, args, { stdio: "ignore", env: childEnv, cwd, windowsHide: true });
  return { child, args };
}

/**
 * GPU-1: tie a launched model server's lifetime to this process: SIGINT / SIGTERM / SIGHUP are forwarded (then this process
 * exits with the child), and if this process exits any other way the child is killed, so no orphaned server keeps VRAM.
 * Returns an unbind function (tests / callers that hand the child over to someone else).
 */
function bindChildLifetime(child, { proc = process, graceMs = 8000 } = {}) {
  const sigs = ["SIGINT", "SIGTERM", "SIGHUP"];
  const alive = () => child.exitCode === null && child.signalCode === null;
  const onSig = (sig) => {
    if (!alive()) return proc.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[sig] || 0));
    try { child.kill(sig); } catch {}
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, graceMs);
    if (t.unref) t.unref();
  };
  const onExit = () => { if (alive()) try { child.kill("SIGKILL"); } catch {} };
  const handlers = sigs.map((s) => { const h = () => onSig(s); proc.on(s, h); return [s, h]; });
  proc.on("exit", onExit);
  const unbind = () => { for (const [s, h] of handlers) proc.removeListener(s, h); proc.removeListener("exit", onExit); };
  child.once("exit", () => { for (const [s, h] of handlers) proc.removeListener(s, h); });
  return unbind;
}

/** Plain-language warnings for backends that keep their own history. Never changes their settings. */
function backendWarnings(config, backends = {}) {
  const w = [];
  const b = (config && config.backends) || {};
  const lm = backends.lmstudio;
  if (b.lmstudio && b.lmstudio.enabled !== false && lm && lm.ok) {
    const server = String(lm.server || "");
    if (/lm studio/i.test(server) || (!/llama|vllm|ollama/i.test(server) && /^https?:\/\/(127\.0\.0\.1|localhost):123[0-9]/.test(String(b.lmstudio.url || "")))) {
      w.push("the LLM backend is LM Studio, which keeps its own conversation history and server logs on this PC (outside this worker's control). Job prompts passed to it can end up in those files. For private jobs serve the model with the hardened llama-server launcher instead (cod-worker launch-llama / worker/lib/privacy.cjs); this worker never changes LM Studio's settings.");
    } else if (/llama\.cpp/i.test(server) && lm.slots != null) {
      w.push("the LLM backend is llama.cpp: make sure it was started with --log-disable --no-slots --no-cache-prompt --cache-ram 0 and without --slot-save-path / --log-file (the hardened launcher does this).");
    } else if (/vllm|ollama/i.test(server)) {
      w.push(`the LLM backend is ${server}: it may log request bodies or keep a request history; check its logging settings.`);
    }
  }
  if (b.comfyui && b.comfyui.enabled !== false && backends.comfyui && backends.comfyui.ok) {
    w.push("the image backend is ComfyUI, which keeps its own /history (prompts and workflow) in memory and writes outputs with embedded prompt metadata to its output folder. Start it with --disable-metadata and clear its history and output/temp folders regularly if jobs are private; this worker never changes ComfyUI's settings.");
  }
  return w;
}

module.exports = { minimalEnv, spawnMinimal, llamaServerArgs, launchLlamaServer, bindChildLifetime, backendWarnings, SECRETISH, BASE_ENV, DOCKER_ENV, FORBIDDEN_LLAMA };
