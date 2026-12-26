"use strict";
function inHours(spec, d = new Date()) {
  const m = String(spec || "00:00-24:00").match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!m) return true;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const t = d.getHours() * 60 + d.getMinutes();
  return start <= end ? t >= start && t < end : t >= start || t < end;
}
module.exports = { inHours };
