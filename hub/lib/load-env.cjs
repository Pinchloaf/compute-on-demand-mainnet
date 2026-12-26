"use strict";
// Copied unchanged from Prism (raydium-review/src/platform/load-env.cjs, commit 9f4b35e).
// Load KEY=VALUE pairs from a local .env into process.env when the name is
// not already set. Values are never logged or returned. The only public
// status is whether a named variable is present and non-empty.
const fs = require("node:fs");
const path = require("node:path");

function parseLine(line) {
  let s = String(line || "").trim();
  if (!s || s.startsWith("#")) return null;
  if (s.startsWith("export ")) s = s.slice(7).trim();
  const eq = s.indexOf("=");
  if (eq < 1) return null;
  const key = s.slice(0, eq).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;
  let val = s.slice(eq + 1).trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    val = val.slice(1, -1);
  return { key, val };
}

function loadEnv(file) {
  const p = file || path.join(__dirname, "..", ".env");
  let names = [];
  try {
    const text = fs.readFileSync(p, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const row = parseLine(line);
      if (!row) continue;
      names.push(row.key);
      if (process.env[row.key] == null || process.env[row.key] === "") process.env[row.key] = row.val;
    }
  } catch (e) {
    if (e && e.code !== "ENOENT") {
      // Missing file is normal. Other errors stay quiet about contents.
    }
  }
  return { file: p, loaded: names.length, present: present(names) };
}

function present(names) {
  const out = {};
  for (const n of names) out[n] = Boolean(process.env[n] && String(process.env[n]).trim());
  return out;
}

function has(name) {
  return Boolean(process.env[name] && String(process.env[name]).trim());
}

// Never return the value. Tests may pass a fake env object.
function read(name, env = process.env) {
  const v = env[name];
  return v && String(v).trim() ? String(v) : "";
}

module.exports = { parseLine, loadEnv, present, has, read };
