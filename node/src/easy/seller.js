// Background seller (started at login by the hidden launcher, or by seller_start / the tray / the setup app).
//   - waits for LM Studio's server (it often starts after login, or after this process),
//   - starts earning with the owner's consent (same start-earning path as `cod-node start-earning`),
//   - re-probes LM Studio every 30 s and re-announces at once when the loaded models change (a model loaded, swapped
//     or unloaded, LM Studio started late or quit), so offers never lag behind what LM Studio really serves,
//   - exits cleanly when the owner stops it (control.json "stopped": true), and stays off until started again.
import fs from "node:fs";
import net from "node:net";
import { C, BK, GM } from "../shared.js";
import { layout, network, sellerEnv, settings, saveSettings, ensureSellerPeerKey, tcpPort } from "./paths.js";
import { control, runningPid, writeStatus } from "./seller-control.js";

export const REPROBE_MS = Number(process.env.COD_EASY_REPROBE_MS) > 0 ? Number(process.env.COD_EASY_REPROBE_MS) : 30000;

export function modelSet(probe, parked = []) {
  const s = new Set(probe && probe.ok ? probe.models || [] : []);
  for (const m of parked || []) if (m && (m.publicId || typeof m === "string")) s.add(typeof m === "string" ? m : m.publicId);
  return [...s].sort();
}
export function modelsChanged(a, b) {
  return JSON.stringify(a || []) !== JSON.stringify(b || []);
}

/**
 * Periodic LM Studio re-probe. probe() -> probeLmStudio result; announce() -> re-publish offers (the provider's
 * announce() re-reads its capabilities, so a changed model list is advertised at once instead of at the next
 * scheduled announce, which can be minutes away on a busy network).
 */
export class Reprober {
  constructor({ probe, announce, onStatus = () => {}, log = () => {}, everyMs = REPROBE_MS, getParked = () => [] }) {
    Object.assign(this, { probe, announce, onStatus, log, everyMs, getParked });
    this.models = null;
    this.timer = null;
    this.gen = 0;
    this.stopped = false;
    this.pendingAnnounce = false;
    this.chain = Promise.resolve();
  }
  async tick() {
    const run = this.chain.then(() => this.#tickOnce(), () => this.#tickOnce());
    this.chain = run.catch(() => {});
    return run;
  }
  async #tickOnce() {
    if (this.stopped) return { changed: false, first: false, models: this.models || [] };
    const gen = ++this.gen;
    const r = await this.probe().catch((e) => ({ ok: false, reason: e.message }));
    if (this.stopped || gen !== this.gen) return { changed: false, first: false, models: this.models || [] };
    const parked = this.getParked ? this.getParked() : [];
    const now = modelSet(r, parked);
    const changed = this.models !== null && modelsChanged(this.models, now);
    const first = this.models === null;
    this.models = now;
    this.onStatus({ lmStudio: { ok: !!r.ok, reason: r.ok ? null : r.reason || null, checkedAt: new Date().toISOString() }, models: now });
    if (changed) this.pendingAnnounce = true;
    if (this.pendingAnnounce) {
      if (changed) this.log(`[seller] LM Studio models changed: ${now.join(", ") || "(none loaded)"}; re-announcing`);
      try {
        await this.announce();
        this.pendingAnnounce = false;
      } catch (e) {
        this.log(`[seller] re-announce failed: ${e.message}`);
      }
    }
    return { changed, first, models: now };
  }
  start() {
    this.stopped = false;
    this.timer = setInterval(() => this.tick().catch(() => {}), this.everyMs);
    this.timer.unref?.();
    return this.tick();
  }
  stop() {
    this.stopped = true;
    this.gen++;
    clearInterval(this.timer);
  }
}

/** Wait until LM Studio serves at least one loaded chat model, or maxMs passes, or shouldStop() says so. */
export async function waitForLmStudio({ probe, maxMs = 120000, everyMs = 10000, shouldStop = () => false, onWait = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  const t0 = now();
  let lastReason = null;
  const elapsed = () => now() - t0;
  for (;;) {
    if (shouldStop()) return { stopped: true };
    if (elapsed() >= maxMs) return { ok: false, timedOut: true, reason: lastReason };
    const r = await probe().catch((e) => ({ ok: false, reason: e.message }));
    if (r.ok) return { ok: true, models: modelSet(r) };
    lastReason = r.reason;
    if (elapsed() >= maxMs) return { ok: false, timedOut: true, reason: r.reason };
    onWait(r);
    const wait = Math.min(everyMs, Math.max(0, maxMs - elapsed()));
    await sleep(wait);
  }
}

/** One seller per data folder: create seller.pid exclusively (a stale file of a dead process is replaced). Returns the other pid, or 0. */
export function acquirePidLock(L, pid = process.pid) {
  fs.mkdirSync(L.seller, { recursive: true });
  for (let i = 0; i < 3; i++) {
    try {
      const fd = fs.openSync(L.sellerPid, "wx", 0o644);
      fs.writeSync(fd, JSON.stringify({ pid, startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return 0;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const other = runningPid(L);
      if (other && other !== pid) return other;
      fs.rmSync(L.sellerPid, { force: true });
    }
  }
  throw new Error("could not take the seller lock " + L.sellerPid);
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen({ port, host: "0.0.0.0" }, () => s.close(() => resolve(true)));
  });
}
export async function pickPort(start, tries = 10, isFree = portFree) {
  if (!Number.isInteger(start) || start < 1 || start > 65535) throw Object.assign(new Error(`seller port must be an integer TCP port 1-65535, got ${start}`), { code: "bad_port" });
  const last = Math.min(65535, start + tries - 1);
  for (let p = start; p <= last; p++) if (await isFree(p)) return p;
  throw Object.assign(new Error(`No free TCP port in ${start}..${last} for the seller`), { code: "no_port" });
}

export async function runSeller(env = process.env, { log = (m) => console.log(`${new Date().toISOString()} ${m}`) } = {}) {
  const L = layout(env);
  const netCfg = network(L);
  if (control(L).stopped) {
    log("[seller] stopped by the owner (seller_start / tray Start to turn it back on); exiting");
    return 0;
  }
  const s = settings(L);
  if (!(s.mode && s.mode.sell)) {
    log("[seller] selling is not enabled in the setup; exiting");
    return 0;
  }
  const other = acquirePidLock(L);
  if (other) {
    log(`[seller] already running (pid ${other}); exiting`);
    return 0;
  }
  const status = (p) => writeStatus(L, p);
  status({ state: "starting", error: null, pid: process.pid });
  try {
    return await serve(L, netCfg, s, env, log, status);
  } catch (e) {
    status({ state: "error", error: e.message, pid: null });
    fs.rmSync(L.sellerPid, { force: true });
    throw e;
  }
}
async function serve(L, netCfg, s, env, log, status) {
  const port = await pickPort(tcpPort(s.sellerPort, netCfg.sellerPort));
  if (port !== Number(s.sellerPort)) saveSettings(L, { sellerPort: port });
  const senv = sellerEnv(L, netCfg, env);
  if (!C.read("consent.json", null, senv)) throw Object.assign(new Error("No owner consent (run the setup app)"), { code: "no_consent" });
  const peerId = await ensureSellerPeerKey(L);
  const probe = () => BK.probeLmStudio(C.loadConfig(senv).backends.lmstudio, C.loadConfig(senv));
  const stopNow = () => !!control(L).stopped;

  status({ state: "waiting_for_lmstudio", listen: senv.COD_LISTEN, peerId });
  const w = await waitForLmStudio({ probe, maxMs: Number(env.COD_EASY_LMS_WAIT_SEC ?? 120) * 1000, shouldStop: stopNow, onWait: (r) => status({ state: "waiting_for_lmstudio", lmStudio: { ok: false, reason: r.reason || null } }) });
  if (w.stopped) return cleanup(L, null, log);
  if (!w.ok) log(`[seller] LM Studio not serving a loaded chat model yet (${w.reason || "no answer"}); starting with CPU tasks and re-checking every ${REPROBE_MS / 1000}s`);

  const { Runtime } = await import("../context.js");
  const rt = new Runtime(senv, { log: (m) => log(m) });
  let summary;
  try {
    summary = await rt.startEarning({});
  } catch (e) {
    await rt.close().catch(() => {});
    throw e;
  }
  status({ state: "earning", wallet: summary.wallet, peerId: summary.peerId, error: null, startedAt: new Date().toISOString() });
  log(`[seller] earning: wallet ${summary.wallet}, peer ${summary.peerId}, listening ${senv.COD_LISTEN}`);
  const rp = new Reprober({ probe, announce: () => rt._provider.announce(), onStatus: status, log, getParked: () => (GM.readGamingState(senv) || {}).parkedModels || [] });
  await rp.start();
  // governance releases: look for a newer endorsed release in the background; the owner decides on the setup page
  const { startUpdateChecks } = await import("./updates.js");
  const stopUpdates = startUpdateChecks(L, netCfg, { log });
  await new Promise((resolve) => {
    const t = setInterval(() => {
      if (stopNow()) clearInterval(t), resolve();
    }, 3000);
    const bye = () => (clearInterval(t), resolve());
    process.once("SIGINT", bye);
    process.once("SIGTERM", bye);
  });
  rp.stop();
  stopUpdates();
  return cleanup(L, rt, log);
}
async function cleanup(L, rt, log) {
  log("[seller] stopping");
  if (rt) await rt.close().catch(() => {});
  writeStatus(L, { state: "stopped", pid: null });
  try {
    fs.rmSync(L.sellerPid, { force: true });
  } catch {}
  return 0;
}
