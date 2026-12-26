"use strict";
// rt8: a UTF-8 BOM (Windows PowerShell 5 Set-Content -Encoding utf8) made config.json unparseable and the worker silently
// ran on the defaults ("Nothing this PC can run"). BOM is ignored now; any other parse error is a named error, never defaults.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const C = require("../worker/lib/config.cjs");

const mkEnv = () => ({ COD_WORKER_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "cod-cfg-")) });
const put = (env, name, buf) => fs.writeFileSync(path.join(env.COD_WORKER_HOME, name), buf);

test("config.json with a UTF-8 BOM loads (no silent fallback to the defaults)", () => {
  const env = mkEnv();
  const cfg = { name: "pc-with-bom", backends: { lmstudio: { enabled: true, url: "http://127.0.0.1:18090/v1", defaultModel: "m" } } };
  put(env, "config.json", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(cfg))]));
  const c = C.loadConfig(env);
  assert.equal(c.name, "pc-with-bom");
  assert.equal(c.backends.lmstudio.url, "http://127.0.0.1:18090/v1");
  assert.deepStrictEqual(C.read("config.json", null, env).name, "pc-with-bom");
});

test("config.json that is not valid JSON is an error naming the file, not the defaults", () => {
  const env = mkEnv();
  put(env, "config.json", '{"name": "x", "backends": {,}}');
  assert.throws(() => C.loadConfig(env), (e) => e.code === "bad_config" && e.message.includes(path.join(env.COD_WORKER_HOME, "config.json")) && /cannot parse/.test(e.message) && /not starting with defaults/.test(e.message));
  put(env, "config.json", "");
  assert.throws(() => C.loadConfig(env), /cannot parse/, "an empty file is damaged too");
});

test("a damaged control.json / consent.json fails loudly instead of meaning 'not paused' / 'no consent'; a damaged secret file never echoes its content", () => {
  const env = mkEnv();
  put(env, "control.json", "{paused: true");
  assert.throws(() => C.read("control.json", {}, env), (e) => e.code === "bad_config" && e.message.includes("control.json"));
  put(env, "credentials.json", 'sk-live-SECRETSECRETSECRET{"apiKey"');
  assert.throws(() => C.read("credentials.json", null, env), (e) => e.code === "bad_config" && !e.message.includes("SECRETSECRET"));
});

test("missing files still give the default; self-written counters (state.json) tolerate damage", () => {
  const env = mkEnv();
  assert.deepStrictEqual(C.read("config.json", null, env), null);
  assert.deepStrictEqual(C.read("control.json", {}, env), {});
  assert.equal(C.loadConfig(env).hubUrl, C.defaultConfig().hubUrl);
  put(env, "state.json", "{trunc");
  assert.deepStrictEqual(C.read("state.json", {}, env), {});
});
