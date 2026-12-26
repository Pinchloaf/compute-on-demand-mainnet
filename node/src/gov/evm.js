// Lane G reviewer programs: bytecode scans (design 4.2 checks 3-5). Pure functions over hex bytecode; no model, no network.
// Disassembly skips PUSH immediates, so data bytes are never read as opcodes. The CBOR metadata tail (if any) is cut off.

const hexToBytes = (h) => {
  const s = String(h || "").replace(/^0x/, "");
  if (s.length % 2 || /[^0-9a-fA-F]/.test(s)) throw new Error("bad hex");
  const b = new Uint8Array(s.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(s.substr(i * 2, 2), 16);
  return b;
};
const toHex = (b) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export const OP = { STOP: 0x00, EQ: 0x14, GT: 0x11, LT: 0x10, SHR: 0x1c, CALLDATALOAD: 0x35, ORIGIN: 0x32, EXTCODESIZE: 0x3b, EXTCODEHASH: 0x3f, JUMPI: 0x57, JUMPDEST: 0x5b, PUSH0: 0x5f, PUSH1: 0x60, PUSH4: 0x63, PUSH20: 0x73, PUSH32: 0x7f, CREATE: 0xf0, CALL: 0xf1, CALLCODE: 0xf2, DELEGATECALL: 0xf4, CREATE2: 0xf5, STATICCALL: 0xfa, INVALID: 0xfe, SELFDESTRUCT: 0xff };
export const OP_NAMES = { 0xf0: "CREATE", 0xf2: "CALLCODE", 0xf4: "DELEGATECALL", 0xf5: "CREATE2", 0xff: "SELFDESTRUCT", 0x32: "ORIGIN", 0x3b: "EXTCODESIZE" };

/** Cut the solc CBOR metadata (last 2 bytes = its length) when present. */
export function stripMetadata(code) {
  if (code.length < 4) return code;
  const n = (code[code.length - 2] << 8) | code[code.length - 1];
  if (n > 0 && n + 2 <= code.length) {
    const start = code.length - 2 - n;
    const first = code[start];
    if (first >= 0xa1 && first <= 0xa5) return code.subarray(0, start);
  }
  return code;
}

/** [{ pc, op, imm }] with PUSH immediates attached (never decoded as code). */
export function disassemble(hex) {
  const code = stripMetadata(hexToBytes(hex));
  const out = [];
  for (let pc = 0; pc < code.length; ) {
    const op = code[pc];
    if (op >= OP.PUSH1 && op <= OP.PUSH32) {
      const n = op - OP.PUSH1 + 1;
      out.push({ pc, op, imm: code.subarray(pc + 1, pc + 1 + n) });
      pc += 1 + n;
    } else {
      out.push({ pc, op, imm: null });
      pc += 1;
    }
  }
  return out;
}

/** Function selectors in the dispatch table: a PUSH4 compared with EQ (direct dispatch) or GT/LT (binary-search split)
 *  within the next two instructions. Split pivots (GT/LT) are not selectors and are dropped. */
export function selectors(hex) {
  const ins = disassemble(hex);
  const sels = new Set();
  for (let i = 0; i < ins.length; i++) {
    const x = ins[i];
    if (x.op !== OP.PUSH4) continue;
    const next = ins.slice(i + 1, i + 4).map((y) => y.op);
    const eqAt = next.indexOf(OP.EQ);
    if (eqAt >= 0 && eqAt <= 1 && !next.slice(0, eqAt).some((o) => o === OP.GT || o === OP.LT)) sels.add(toHex(x.imm));
  }
  return [...sels].sort();
}

/** Counts of denylisted / listed opcodes (real instructions only). */
export function opcodeScan(hex) {
  const counts = {};
  for (const x of disassemble(hex)) if (OP_NAMES[x.op]) counts[OP_NAMES[x.op]] = (counts[OP_NAMES[x.op]] || 0) + 1;
  return counts;
}

/** 20-byte constants pushed by the code (PUSH20), minus all-0xff masks and zero. Immutables are zero in build output. */
export function hardcodedAddresses(hex) {
  const out = new Set();
  for (const x of disassemble(hex)) {
    if (x.op !== OP.PUSH20) continue;
    const h = toHex(x.imm);
    if (/^0x(?:f{40}|0{40})$/i.test(h)) continue;
    out.add(h.toLowerCase());
  }
  return [...out].sort();
}

export const _internal = { hexToBytes, toHex };
