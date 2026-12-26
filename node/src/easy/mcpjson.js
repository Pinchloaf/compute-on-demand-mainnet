// LM Studio's mcp.json: add / update / remove the "compute-on-demand" server without touching any other server.
// Location (LM Studio docs, 0.3.17+): %USERPROFILE%\.lmstudio\mcp.json on Windows, ~/.lmstudio/mcp.json on macOS/Linux
// (Cursor notation: { "mcpServers": { name: { command, args, env } } }). LM Studio reloads the file when it changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ENTRY = "compute-on-demand";

export function mcpJsonPath(env = process.env) {
  if (env.COD_LMSTUDIO_MCP_JSON) return env.COD_LMSTUDIO_MCP_JSON;
  // Windows: LM Studio uses %USERPROFILE%\.lmstudio; a HOME set by Git Bash / MSYS (often /c/Users/x or a different
  // folder) must not redirect it
  const home = process.platform === "win32" ? env.USERPROFILE || os.homedir() : env.HOME || os.homedir();
  return path.join(home, ".lmstudio", "mcp.json");
}

/** JSON, or JSON with // and /* comments and trailing commas (hand-edited files). Throws on anything else. */
export function parseLenient(text) {
  try {
    return JSON.parse(text);
  } catch (e0) {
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
      else if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; }
      else if (c === "/" && n === "*") { const j = text.indexOf("*/", i + 2); i = j < 0 ? text.length : j + 2; }
      else (out += c), (i += 1);
    }
    try {
      return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
    } catch {
      throw Object.assign(new Error(`LM Studio's mcp.json is not valid JSON (${e0.message}); it was left unchanged. Fix it in LM Studio (Program > Install > Edit mcp.json) and run the setup again.`), { code: "mcp_json_invalid" });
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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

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
    backup = `${file}.cod-backup-${now.toISOString().replace(/[:.]/g, "-")}`;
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
