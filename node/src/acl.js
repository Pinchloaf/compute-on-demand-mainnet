import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const done = new Set();
const failed = new Map(); // dir -> warning text (each folder is reported on stderr once)
function warnOnce(dir, why, warn) {
  const text = `could not make ${dir} owner-only (${String(why).slice(0, 160)}); other accounts on this PC may be able to read it. Fix the folder's permissions or move it to a folder under your user profile.`;
  if (!failed.has(dir)) warn(`[cod-node] WARNING: ${text}\n`);
  failed.set(dir, text);
  return text;
}
const toStderr = (s) => process.stderr.write(s);

/**
 * File modes (0o600) are ignored on Windows: a node home on a data drive (e.g. G:\) usually inherits
 * "Authenticated Users: Modify", so any local account could read the keystore, exported keys, the libp2p
 * key and job results. On win32 this replaces the directory's ACL with "current user + SYSTEM, full control,
 * inherited by everything below" (icacls /inheritance:r). Never throws: a failure returns false and is reported on
 * stderr once per folder (audit t346 #9: it used to be silent).
 * No-op elsewhere (POSIX modes already apply).
 *
 * Never pass /T together with /inheritance:r: it strips the inherited entries from every EXISTING child
 * without giving them the new owner entry, leaving files with an empty ACL that even their owner cannot
 * read (soak test 2026-12-04: wallet.json unreadable). The directory is locked on its own (children that
 * inherit follow it automatically), then a second pass switches inheritance back ON for the children
 * (/inheritance:e on dir\* /T), which also repairs files an older version already emptied.
 */
export function restrictToOwner(dir, { platform = process.platform, exec = execFileSync, user = process.env.USERNAME || os.userInfo().username, env = process.env, warn = toStderr } = {}) {
  if (platform !== "win32" || !dir || env.COD_SKIP_ACL === "1") return false;
  if (done.has(dir)) return true;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const opts = { stdio: "ignore", windowsHide: true, timeout: 30000 };
    exec("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`, "/grant:r", "*S-1-5-18:(OI)(CI)F", "/C", "/Q"], opts);
    try {
      // children: inherit from the (now owner-only) directory again; fails harmlessly when the directory is empty
      exec("icacls", [path.join(dir, "*"), "/inheritance:e", "/T", "/C", "/Q"], opts);
    } catch {
      /* nothing to repair */
    }
    done.add(dir);
    failed.delete(dir);
    return true;
  } catch (e) {
    warnOnce(dir, "icacls: " + ((e && e.message) || e), warn);
    return false;
  }
}
/**
 * Lock a folder that holds keys: the Windows ACL above, or mode 0700 on POSIX (mkdir's mode does not change a folder that
 * already exists). Returns { ok, warning }; warning is null when the folder is locked or COD_SKIP_ACL=1 skipped the ACL step.
 */
export function lockDir(dir, { platform = process.platform, env = process.env, warn = toStderr, chmod = fs.chmodSync, what = "folder", ...rest } = {}) {
  if (platform === "win32") {
    if (env.COD_SKIP_ACL === "1") return { ok: false, warning: null };
    const ok = restrictToOwner(dir, { platform, env, warn, ...rest });
    return { ok, warning: ok ? null : `The ${what}: ${failed.get(dir)}` };
  }
  try {
    if (fs.statSync(dir).mode & 0o077) chmod(dir, 0o700);
    failed.delete(dir);
    return { ok: true, warning: null };
  } catch (e) {
    return { ok: false, warning: `The ${what}: ${warnOnce(dir, "chmod: " + ((e && e.message) || e), warn)}` };
  }
}
