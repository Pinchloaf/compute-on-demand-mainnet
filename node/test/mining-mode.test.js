import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const MM = createRequire(import.meta.url)("../../worker/lib/mining-mode.cjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-mining-"));
  const log = path.join(dir, "calls.log");
  const pause = path.join(dir, "pause.sh");
  const resume = path.join(dir, "resume.sh");
  fs.writeFileSync(pause, "#!/bin/sh\necho pause >> " + JSON.stringify(log) + "\n");
  fs.writeFileSync(resume, "#!/bin/sh\necho resume >> " + JSON.stringify(log) + "\n");
  fs.chmodSync(pause, 0o755);
  fs.chmodSync(resume, 0o755);
  const env = {
    ...process.env,
    COD_WORKER_HOME: path.join(dir, "worker"),
    COD_EASY_HOME: path.join(dir, "easy"),
  };
  fs.mkdirSync(env.COD_WORKER_HOME, { recursive: true });
  const config = {
    mining: {
      enabled: true,
      pauseCmd: [pause],
      resumeCmd: [resume],
      resumeDelaySec: 0.15,
      maxLoadSec: 2,
      watchdogMin: 1,
      commandTimeoutSec: 5,
    },
  };
  fs.writeFileSync(path.join(env.COD_WORKER_HOME, "config.json"), JSON.stringify(config));
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split(/\n/).filter(Boolean) : []);
  return { dir, env, calls, config };
}

function mode(fx, extra = {}) {
  return new MM.MiningMode({
    env: fx.env,
    vramFn: async () => null,
    sleep: (ms) => sleep(Math.min(ms, 20)),
    ...extra,
  });
}

test("mining presets are only the documented local pause or stop APIs", () => {
  assert.deepEqual(Object.keys(MM.PRESETS).sort(), ["bzminer", "trex"]);
  assert.deepEqual(MM.PRESETS.trex.pauseCmd, ["GET", "http://127.0.0.1:4067/control?pause=true"]);
  assert.deepEqual(MM.PRESETS.bzminer.pauseCmd, ["POST", "http://127.0.0.1:4014/api/mining", "{\"action\":\"stop\"}"]);
});

test("job failure and crash recovery always resume the miner", async () => {
  const fx = fixture();
  const m = mode(fx);
  await m.start();
  assert.equal((await m.beginJob()).ok, true);
  await m.endJob({ ok: false });
  await sleep(250);
  assert.deepEqual(fx.calls(), ["pause", "resume"]);
  await m.stop();

  const fx3 = fixture();
  const m3 = mode(fx3);
  await m3.start();
  assert.equal((await m3.beginJob()).ok, true);
  const stateFile = path.join(fx3.env.COD_WORKER_HOME, "mining-state.json");
  const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  saved.pid = 999999;
  saved.paused = true;
  fs.writeFileSync(stateFile, JSON.stringify(saved));
  const m4 = mode(fx3);
  await m4.start();
  assert.equal(fx3.calls().includes("resume"), true);
  assert.equal(m4.paused, false);
  await m4.stop();
});

test("watchdog resumes a miner left paused with no running job", async () => {
  const fx = fixture();
  const m = mode(fx);
  await m.start();
  assert.equal((await m.beginJob()).ok, true);
  m.active = 0;
  m.pausedAt = Date.now() - 2 * 60000;
  await m.watchdog();
  assert.equal(m.paused, false);
  assert.equal(fx.calls().at(-1), "resume");
  await m.stop();
});

test("back-to-back jobs keep the miner paused through the grace period", async () => {
  const fx = fixture();
  fx.config.mining.resumeDelaySec = 0.4;
  fs.writeFileSync(path.join(fx.env.COD_WORKER_HOME, "config.json"), JSON.stringify(fx.config));
  const m = mode(fx);
  await m.start();
  assert.equal((await m.beginJob()).ok, true);
  await m.endJob({ ok: true });
  assert.equal((await m.beginJob()).ok, true);
  await sleep(500);
  assert.deepEqual(fx.calls(), ["pause"]);
  await m.endJob({ ok: true });
  await sleep(700);
  assert.deepEqual(fx.calls(), ["pause", "resume"]);
  assert.equal(m.jobsDoneToday, 2);
  await m.stop();
});

test("deadline gate refuses a bid when load plus run time does not fit", async () => {
  const fx = fixture();
  const m = mode(fx);
  m.estimates = { loadSec: [40], runSec: [80] };
  assert.equal(m.fitsDeadline({ deadlineSec: 600 }), true);
  assert.equal(m.fitsDeadline({ deadlineSec: 120 }), false);
  assert.equal(m.fitsDeadline({ deadlineAt: Math.floor(Date.now() / 1000) + 30 }), false);
  fx.config.mining.enabled = false;
  fs.writeFileSync(path.join(fx.env.COD_WORKER_HOME, "config.json"), JSON.stringify(fx.config));
  assert.equal(m.fitsDeadline({ deadlineSec: 1 }), true);
});

test("miner commands are not run through a shell and remote HTTP is refused", async () => {
  const bad = await MM.runCommand(["bash", "-c", "echo hi"]);
  assert.equal(bad.ok, false);
  const remote = await MM.runCommand(["GET", "http://example.com/pause"]);
  assert.equal(remote.ok, false);
  const ops = await MM.runCommand("pause.sh && resume.sh");
  assert.equal(ops.ok, false);
});
