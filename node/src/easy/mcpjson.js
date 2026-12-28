// LM Studio's mcp.json: add / update / remove the "compute-on-demand" server without touching any other server.
// Location (LM Studio docs, 0.3.17+): %USERPROFILE%\.lmstudio\mcp.json on Windows, ~/.lmstudio/mcp.json on macOS/Linux
// (Cursor notation: { "mcpServers": { name: { command, args, env } } }). LM Studio reloads the file when it changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const ENTRY = "compute-on-demand";

export function mcpJsonPath(env = process.env) {
  if (env.COD_LMSTUDIO_MCP_JSON) return env.COD_LMSTUDIO_MCP_JSON;
  // Windows: LM Studio uses %USERPROFILE%\.lmstudio; a HOME set by Git Bash / MSYS (often /c/Users/x or a different
  // folder) must not redirect it
  const home = process.platform === "win32" ? env.USERPROFILE || os.homedir() : env.HOME || os.homedir();
  return path.join(home, ".lmstudio", "mcp.json");
}

const invalidJson = (e0) => Object.assign(new Error(`LM Studio's mcp.json is not valid JSON (${e0 && e0.message ? e0.message : "malformed JSONC"}); it was left unchanged. Fix it in LM Studio (Program > Install > Edit mcp.json) and run the setup again.`), { code: "mcp_json_invalid" });

/** Strip // and /* comments and trailing commas without touching quoted text. */
function stripJsonc(text) {
  let out = "", i = 0, str = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (str) {
      out += c;
      if (c === "\\") (out += n ?? ""), (i += 2);
      else (str = c !== '"'), (i += 1);
      continue;
    }
    if (c === '"') (str = true), (out += c), (i += 1);
    else if (c === "/" && n === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (c === "/" && n === "*") {
      const j = text.indexOf("*/", i + 2);
      if (j < 0) throw invalidJson({ message: "unterminated block comment" });
      out += " "; // keep tokens on either side of the comment apart (1/*x*/2 stays two tokens)
      i = j + 2;
    } else (out += c), (i += 1);
  }
  return stripTrailingCommas(out);
}

/** Drop a comma only when it follows a value and the next token is } or ]. */
function stripTrailingCommas(text) {
  let out = "", i = 0, str = false, last = "";
  while (i < text.length) {
    const c = text[i];
    if (str) {
      out += c;
      if (c === "\\") (out += text[i + 1] ?? ""), (i += 2);
      else (str = c !== '"'), (i += 1);
      continue;
    }
    if (c === '"') (str = true), (out += c), (last = '"'), (i += 1);
    else if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      const next = text[j];
      const trailing = (next === "}" || next === "]") && last !== "" && last !== "," && last !== "[" && last !== "{" && last !== ":";
      if (!trailing) (out += c), (last = ",");
      i += 1;
    } else {
      out += c;
      if (!/\s/.test(c)) last = c;
      i += 1;
    }
  }
  return out;
}

/** JSON, or JSON with // and /* comments and trailing commas (hand-edited files). Throws on anything else. */
export function parseLenient(text) {
  try {
    return JSON.parse(text);
  } catch (e0) {
    try {
      return JSON.parse(stripJsonc(text));
    } catch (e1) {
      if (e1 && e1.code === "mcp_json_invalid") throw e1;
      throw invalidJson(e0);
    }
  }
}

function load(file) {
  if (!fs.existsSync(file)) return { exists: false, raw: null, doc: { mcpServers: {} } };
  const raw = fs.readFileSync(file, "utf8");
  const doc = raw.trim() ? parseLenient(raw.replace(/^\uFEFF/, "")) : { mcpServers: {} };
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw Object.assign(new Error("LM Studio's mcp.json does not hold a JSON object; it was left unchanged"), { code: "mcp_json_invalid" });
  if (doc.mcpServers == null) doc.mcpServers = {};
  if (typeof doc.mcpServers !== "object" || Array.isArray(doc.mcpServers)) throw Object.assign(new Error('LM Studio\'s mcp.json has an "mcpServers" that is not an object; it was left unchanged'), { code: "mcp_json_invalid" });
  return { exists: true, raw, doc };
}
function save(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, file);
}
const stable = (v) => (Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

/**
 * Add or update our entry. The first time we change the file, a copy of the original is saved next to it
 * (mcp.json.cod-backup-<time>) and what was there before (no file / no entry / an older entry) is returned
 * in `prior` so the uninstaller can put it back. Idempotent: an identical entry leaves the file untouched.
 */
export function installEntry(entry, { file = mcpJsonPath(), now = new Date() } = {}) {
  const cur = load(file);
  const before = cur.doc.mcpServers[ENTRY];
  if (before && same(before, entry)) return { file, changed: false, backup: null, prior: null };
  let backup = null;
  if (cur.exists) {
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    backup = `${file}.cod-backup-${stamp}`;
    if (fs.existsSync(backup)) backup = `${file}.cod-backup-${stamp}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(backup, cur.raw);
  }
  const doc = { ...cur.doc, mcpServers: { ...cur.doc.mcpServers, [ENTRY]: entry } };
  save(file, doc);
  return { file, changed: true, backup, prior: { fileExisted: cur.exists, entry: before ?? null }, otherServers: Object.keys(doc.mcpServers).filter((k) => k !== ENTRY) };
}

/**
 * Remove our entry (uninstall). `prior` = what installEntry reported the first time: an entry that was there before
 * the installer (e.g. a hand-made one) is put back; a file the installer created is deleted again if nothing else is
 * in it. Servers the user added since are kept.
 */
export function removeEntry({ file = mcpJsonPath(), prior = null } = {}) {
  if (!fs.existsSync(file)) return { file, changed: false };
  const cur = load(file);
  const servers = { ...cur.doc.mcpServers };
  const had = ENTRY in servers;
  if (prior && prior.entry) servers[ENTRY] = prior.entry;
  else delete servers[ENTRY];
  const doc = { ...cur.doc, mcpServers: servers };
  if (prior && prior.fileExisted === false && !Object.keys(servers).length && Object.keys(doc).length === 1) {
    fs.rmSync(file, { force: true });
    return { file, changed: true, deletedFile: true };
  }
  if (!had && !(prior && prior.entry)) return { file, changed: false };
  save(file, doc);
  return { file, changed: true, restoredPrior: !!(prior && prior.entry) };
}

export function readEntry({ file = mcpJsonPath() } = {}) {
  try {
    return load(file).doc.mcpServers[ENTRY] || null;
  } catch {
    return null;
  }
}
