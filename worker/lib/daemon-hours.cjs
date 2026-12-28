"use strict";
function validHours(spec) {
  const m = String(spec || "").match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!m) return false;
  const sh = Number(m[1]), sm = Number(m[2]), eh = Number(m[3]), em = Number(m[4]);
  if (sm > 59 || em > 59 || sh > 23) return false;
  if (eh > 24 || (eh === 24 && em !== 0)) return false;
  return true;
}
function inHours(spec, d = new Date()) {
  const raw = spec == null || spec === "" ? "00:00-24:00" : String(spec);
  if (!validHours(raw)) return false;
  const m = raw.match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const t = d.getHours() * 60 + d.getMinutes();
  return start <= end ? t >= start && t < end : t >= start || t < end;
}
module.exports = { inHours, validHours };
