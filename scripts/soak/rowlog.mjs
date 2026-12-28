// Crash-safe result files for the soak driver (issue #26).
// A hard stop (power loss, OOM kill, reboot) used to leave the CSV with a NUL-filled / half-written last line,
// because rows were appended without fsync and the .stuck.json / .done files were only written at the very end.
//  - appendRow: one write() of the whole line, then fsync, so a row is either fully on disk or not there at all
//  - repairLog:  cut a log back to its last complete line (drops NUL padding and a partial row) - run it on any file a
//                crashed run left behind before reading it or appending more
//  - writeAtomic: write a temp file, fsync it, rename over the target (readers never see a half-written file)
import fs from "node:fs";

/** Write every byte of `data`, looping on short writes. Throws if writeSync returns 0. */
export function writeFully(fd, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  let offset = 0;
  while (offset < buf.length) {
    const n = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (!n) {
      const err = new Error("short write: wrote 0 bytes");
      err.code = "EIO";
      throw err;
    }
    offset += n;
  }
}

export function appendRow(file, line) {
  const payload = line.endsWith("\n") ? line : line + "\n";
  const before = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const fd = fs.openSync(file, "a");
  try {
    writeFully(fd, payload);
    fs.fsyncSync(fd);
  } catch (e) {
    try {
      fs.ftruncateSync(fd, before);
      fs.fsyncSync(fd);
    } catch {}
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}

/** Truncate `file` to its last complete line. Returns the number of bytes removed (0 = it was already clean). */
export function repairLog(file) {
  if (!fs.existsSync(file)) return 0;
  const buf = fs.readFileSync(file);
  let end = buf.length;
  while (end > 0 && buf[end - 1] === 0) end--; // NUL padding left by a crash
  const nl = buf.lastIndexOf(0x0a, end - 1);
  const keep = end > 0 && buf[end - 1] === 0x0a ? end : nl + 1; // a final partial line is dropped
  if (keep === buf.length) return 0;
  const fd = fs.openSync(file, "r+");
  try {
    fs.ftruncateSync(fd, keep);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return buf.length - keep;
}

export function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, "w");
    writeFully(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd != null) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// node rowlog.mjs repair <file...>   - clean the logs a crashed run left behind
if (process.argv[1] && process.argv[1].endsWith("rowlog.mjs") && process.argv[2] === "repair") {
  for (const f of process.argv.slice(3)) console.log(f, "removed", repairLog(f), "bytes");
}
