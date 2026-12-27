"use strict";
// Backend-specific VRAM unload and reload adapters for Gaming PC mode.
// Strictly unloads ONLY the model IDs offered by this provider — never calls --all or touches
// models the owner loaded for their own use. Loopback URL checks (backends.cjs checkUrl) apply.
const { execFile } = require("node:child_process");
const BK = require("./backends.cjs");

// A model id is passed to the lms CLI as an argv element. execFile never uses a shell, but an id that starts with "-"
// would be parsed by lms as an option ("--all" unloads every model the owner has loaded), and on Windows lms is a
// .cmd shim that Node runs through cmd.exe, where shell metacharacters in an argument can start a second command.
// Only plain model identifiers reach the CLI; anything else falls back to the owner's custom command or fails.
const SAFE_CLI_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._\/@:+ -]{0,255}$/;
function safeCliModelId(id) {
  const s = String(id == null ? "" : id);
  return SAFE_CLI_MODEL_ID.test(s) && !s.includes("..") ? s : null;
}

// Custom commands are owner configuration, but a typo or a copied snippet must not turn into a shell: refuse shell
// interpreters invoked with an inline-script flag, and refuse shell operators anywhere in the command string.
const SHELL_BINS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe", "wscript", "cscript"]);
const INLINE_FLAGS = new Set(["-c", "/c", "/k", "-command", "-encodedcommand", "-enc"]);
function checkCustomCommand(parsed) {
  if (!parsed) return "empty command";
  const base = String(parsed.bin).split(/[\\/]/).pop().toLowerCase();
  if (SHELL_BINS.has(base) && parsed.args.some((a) => INLINE_FLAGS.has(String(a).toLowerCase()))) return "custom command must not run an inline shell script";
  return null;
}

function authHeaders(cfg, env = process.env) {
  const key = (cfg && cfg.apiKey) || env.COD_LMSTUDIO_API_KEY;
  return key ? { authorization: "Bearer " + key } : {};
}

function defaultExec(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: opts.timeout || 30000, windowsHide: true, maxBuffer: 1 << 20, env: opts.env || process.env }, (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? err.code || 1 : 0, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err ? err.message : null });
      });
    } catch (e) {
      resolve({ ok: false, code: 1, stdout: "", stderr: "", error: e.message });
    }
  });
}

function splitCommand(cmdStr) {
  const s = String(cmdStr || "").trim();
  if (!s) return null;
  const parts = [];
  let cur = "", quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { parts.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts.length ? { bin: parts[0], args: parts.slice(1) } : null;
}

function detectBackendKind(lmsProbe, lmsCfg = {}) {
  const explicit = String(lmsCfg.kind || "").toLowerCase();
  if (["ollama", "lmstudio", "llama-server"].includes(explicit)) return explicit;
  const srv = String((lmsProbe && lmsProbe.server) || lmsCfg.label || "").toLowerCase();
  if (/ollama/.test(srv)) return "ollama";
  if (/lms*studio/.test(srv)) return "lmstudio";
  if (/llama/.test(srv)) return "llama-server";
  const url = String(lmsCfg.url || "");
  if (/:11434\b/.test(url)) return "ollama";
  if (/:1234\b/.test(url)) return "lmstudio";
  return "generic";
}

const MAX_BODY_BYTES = 256 * 1024;

async function postJson(fetchFn, url, body, { headers = {}, timeoutMs = 15000 } = {}) {
  const r = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error", // never follow a backend redirect (it could carry the LM Studio API key elsewhere)
  });
  // Bounded read: a broken or hostile local backend must not exhaust memory with an endless body.
  let text = "";
  try {
    if (r.body && typeof r.body.getReader === "function") {
      const reader = r.body.getReader();
      let n = 0;
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(Buffer.from(value));
      }
      text = Buffer.concat(chunks).toString("utf8");
    } else text = String(await r.text().catch(() => "")).slice(0, MAX_BODY_BYTES);
  } catch {
    text = "";
  }
  return { ok: r.ok, status: r.status, text };
}

async function runCustomCommand(cmdStr, model, { execFn, env = process.env }) {
  const parsed = splitCommand(cmdStr);
  if (!parsed) return { ok: false, error: "empty command" };
  const bad = checkCustomCommand(parsed);
  if (bad) return { ok: false, code: 1, error: bad };
  if (/[&|<>^;$`\r\n]/.test(String(cmdStr))) return { ok: false, code: 1, error: "custom command contains shell operators" };
  // Pass model ID via env variable (never shell-interpolated) so model IDs cannot inject commands.
  return execFn(parsed.bin, parsed.args, {
    timeout: 60000,
    env: { ...env, COD_MODEL_ID: String(model.backendId || model.publicId || ""), COD_MODEL_PUBLIC_ID: String(model.publicId || "") },
  });
}

async function unloadOneOllama(base, model, { fetchFn, headers }) {
  const r = await postJson(fetchFn, base + "/api/generate", { model: model.backendId, prompt: "", keep_alive: 0 }, { headers, timeoutMs: 15000 });
  return r.ok ? { ok: true, method: "ollama:/api/generate" } : { ok: false, method: "ollama:/api/generate", error: `HTTP ${r.status}` };
}

async function reloadOneOllama(base, model, { fetchFn, headers }) {
  const r = await postJson(fetchFn, base + "/api/generate", { model: model.backendId, prompt: "", keep_alive: "5m" }, { headers, timeoutMs: 60000 });
  return r.ok ? { ok: true, method: "ollama:/api/generate" } : { ok: false, method: "ollama:/api/generate", error: `HTTP ${r.status}` };
}

async function unloadOneLmStudio(base, model, { fetchFn, execFn, headers, gamingCfg, env }) {
  // 1. Try LM Studio REST unload endpoints (v1 then v0) for this specific model only.
  for (const ep of ["/api/v1/models/unload", "/api/v0/models/unload"]) {
    try {
      const r = await postJson(fetchFn, base + ep, { instance_id: model.backendId, model: model.backendId }, { headers, timeoutMs: 10000 });
      if (r.ok) return { ok: true, method: `lmstudio:${ep}` };
    } catch {}
  }
  // 2. Fallback to lms CLI for ONLY this model (never --all). Unsafe ids are never passed to the CLI.
  const cliId = safeCliModelId(model.backendId);
  const cli = cliId ? await execFn(env.COD_LMS_BIN || "lms", ["unload", cliId], { timeout: 20000, env }) : { ok: false, code: 1, error: "model id is not safe to pass to the lms CLI" };
  if (cli.ok) return { ok: true, method: "lms-cli" };
  // 3. Optional owner-configured unload command.
  if (gamingCfg && gamingCfg.unloadCommand) {
    const custom = await runCustomCommand(gamingCfg.unloadCommand, model, { execFn, env });
    if (custom.ok) return { ok: true, method: "custom-command" };
    return { ok: false, method: "custom-command", error: custom.error || `exit ${custom.code}` };
  }
  return { ok: false, method: "lms-cli", error: cli.error || `lms unload exited ${cli.code}` };
}

async function reloadOneLmStudio(base, model, { fetchFn, execFn, headers, gamingCfg, env }) {
  // 1. Try LM Studio REST load endpoints (v1 then v0).
  for (const ep of ["/api/v1/models/load", "/api/v0/models/load"]) {
    try {
      const r = await postJson(fetchFn, base + ep, { model: model.backendId }, { headers, timeoutMs: 60000 });
      if (r.ok) return { ok: true, method: `lmstudio:${ep}` };
    } catch {}
  }
  // 2. Fallback to lms CLI load for this model. Unsafe ids are never passed to the CLI.
  const cliId = safeCliModelId(model.backendId);
  const cli = cliId ? await execFn(env.COD_LMS_BIN || "lms", ["load", cliId, "--yes"], { timeout: 60000, env }) : { ok: false, code: 1, error: "model id is not safe to pass to the lms CLI" };
  if (cli.ok) return { ok: true, method: "lms-cli" };
  // 3. Optional owner-configured reload command.
  if (gamingCfg && gamingCfg.reloadCommand) {
    const custom = await runCustomCommand(gamingCfg.reloadCommand, model, { execFn, env });
    if (custom.ok) return { ok: true, method: "custom-command" };
    return { ok: false, method: "custom-command", error: custom.error || `exit ${custom.code}` };
  }
  return { ok: false, method: "lms-cli", error: cli.error || `lms load exited ${cli.code}` };
}

/**
 * Unload ONLY the specified offered models from the active LLM backend (and optionally ComfyUI).
 * models: [{ publicId, backendId, details? }]
 */
async function unloadModels({
  models = [],
  config = {},
  lmsProbe = null,
  gamingCfg = null,
  env = process.env,
  fetchFn = globalThis.fetch,
  execFn = defaultExec,
  managedServer = null,
} = {}) {
  const g = gamingCfg || (config && config.gaming) || {};
  const lmsCfg = (config && config.backends && config.backends.lmstudio) || {};
  const list = (models || []).filter((m) => m && (m.backendId || m.publicId)).map((m) => ({
    publicId: m.publicId || m.backendId,
    backendId: m.backendId || m.publicId,
    details: m.details || null,
  }));
  const kind = detectBackendKind(lmsProbe, lmsCfg);
  const unloaded = [];
  const failed = [];

  if (list.length > 0 && lmsCfg.enabled !== false && lmsCfg.url) {
    const base = BK.checkUrl(lmsCfg.url, config);
    const headers = authHeaders(lmsCfg, env);

    if (kind === "llama-server") {
      // Only stop a llama-server explicitly marked managed by COD (never kill external servers).
      if (g.managedLlamaServer && managedServer && typeof managedServer.stop === "function") {
        try {
          await managedServer.stop();
          for (const m of list) unloaded.push({ ...m, method: "managed-llama-server" });
        } catch (e) {
          for (const m of list) failed.push({ ...m, error: e.message });
        }
      } else if (g.unloadCommand) {
        for (const m of list) {
          const r = await runCustomCommand(g.unloadCommand, m, { execFn, env });
          if (r.ok) unloaded.push({ ...m, method: "custom-command" });
          else failed.push({ ...m, error: r.error || `exit ${r.code}` });
        }
      } else {
        for (const m of list) failed.push({ ...m, error: "unmanaged llama-server (set gaming.managedLlamaServer or unloadCommand)" });
      }
    } else if (kind === "ollama") {
      for (const m of list) {
        try {
          const r = await unloadOneOllama(base, m, { fetchFn, headers });
          if (r.ok) unloaded.push({ ...m, method: r.method });
          else failed.push({ ...m, error: r.error });
        } catch (e) {
          failed.push({ ...m, error: e.message });
        }
      }
    } else if (kind === "lmstudio") {
      for (const m of list) {
        try {
          const r = await unloadOneLmStudio(base, m, { fetchFn, execFn, headers, gamingCfg: g, env });
          if (r.ok) unloaded.push({ ...m, method: r.method });
          else failed.push({ ...m, error: r.error });
        } catch (e) {
          failed.push({ ...m, error: e.message });
        }
      }
    } else if (g.unloadCommand) {
      for (const m of list) {
        const r = await runCustomCommand(g.unloadCommand, m, { execFn, env });
        if (r.ok) unloaded.push({ ...m, method: "custom-command" });
        else failed.push({ ...m, error: r.error || `exit ${r.code}` });
      }
    } else {
      for (const m of list) failed.push({ ...m, error: `backend ${kind} does not support targeted model unload` });
    }
  }

  let comfyFreed = false;
  const comfyCfg = config && config.backends && config.backends.comfyui;
  if (g.unloadComfyUi && comfyCfg && comfyCfg.enabled && comfyCfg.url) {
    try {
      const cBase = BK.checkUrl(comfyCfg.url, config);
      const r = await postJson(fetchFn, cBase + "/free", { unload_models: true, free_memory: true }, { timeoutMs: 10000 });
      comfyFreed = !!r.ok;
    } catch {
      comfyFreed = false;
    }
  }

  return { ok: failed.length === 0, kind, unloaded, failed, comfyFreed };
}

/**
 * Reload specified parked models back into the active LLM backend.
 */
async function reloadModels({
  models = [],
  config = {},
  lmsProbe = null,
  gamingCfg = null,
  env = process.env,
  fetchFn = globalThis.fetch,
  execFn = defaultExec,
  managedServer = null,
} = {}) {
  const g = gamingCfg || (config && config.gaming) || {};
  const lmsCfg = (config && config.backends && config.backends.lmstudio) || {};
  const list = (models || []).filter((m) => m && (m.backendId || m.publicId)).map((m) => ({
    publicId: m.publicId || m.backendId,
    backendId: m.backendId || m.publicId,
    details: m.details || null,
  }));
  const kind = detectBackendKind(lmsProbe, lmsCfg);
  const reloaded = [];
  const failed = [];
  if (!list.length) return { ok: true, kind, reloaded, failed };

  const base = lmsCfg.url ? BK.checkUrl(lmsCfg.url, config) : null;
  const headers = authHeaders(lmsCfg, env);

  if (kind === "llama-server") {
    if (g.managedLlamaServer && managedServer && typeof managedServer.start === "function") {
      try {
        await managedServer.start();
        for (const m of list) reloaded.push({ ...m, method: "managed-llama-server" });
      } catch (e) {
        for (const m of list) failed.push({ ...m, error: e.message });
      }
    } else if (g.reloadCommand) {
      for (const m of list) {
        const r = await runCustomCommand(g.reloadCommand, m, { execFn, env });
        if (r.ok) reloaded.push({ ...m, method: "custom-command" });
        else failed.push({ ...m, error: r.error || `exit ${r.code}` });
      }
    } else {
      for (const m of list) failed.push({ ...m, error: "unmanaged llama-server (set gaming.managedLlamaServer or reloadCommand)" });
    }
  } else if (kind === "ollama" && base) {
    for (const m of list) {
      try {
        const r = await reloadOneOllama(base, m, { fetchFn, headers });
        if (r.ok) reloaded.push({ ...m, method: r.method });
        else failed.push({ ...m, error: r.error });
      } catch (e) {
        failed.push({ ...m, error: e.message });
      }
    }
  } else if (kind === "lmstudio" && base) {
    for (const m of list) {
      try {
        const r = await reloadOneLmStudio(base, m, { fetchFn, execFn, headers, gamingCfg: g, env });
        if (r.ok) reloaded.push({ ...m, method: r.method });
        else failed.push({ ...m, error: r.error });
      } catch (e) {
        failed.push({ ...m, error: e.message });
      }
    }
  } else if (g.reloadCommand) {
    for (const m of list) {
      const r = await runCustomCommand(g.reloadCommand, m, { execFn, env });
      if (r.ok) reloaded.push({ ...m, method: "custom-command" });
      else failed.push({ ...m, error: r.error || `exit ${r.code}` });
    }
  } else {
    for (const m of list) failed.push({ ...m, error: `backend ${kind} does not support targeted model reload` });
  }

  return { ok: failed.length === 0, kind, reloaded, failed };
}

module.exports = {
  detectBackendKind,
  splitCommand,
  safeCliModelId,
  unloadModels,
  reloadModels,
};
