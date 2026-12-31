// Result comparison used by dispute verifiers. The verifier re-runs the job and compares its
// output with the provider's committed result:
//   - deterministic jobs (run_cpu_task): exact match of the canonical JSON
//   - images: perceptual hash (dHash 64-bit, Hamming distance) + 8x8 colour thumbnail distance + alpha mask
//   - text (llm_chat, transcribe_audio): character-trigram cosine similarity
// Thresholds are deliberately loose: the question is "did the provider do this job" (right
// model/prompt/seed), not "is it bit-identical" (GPUs and samplers are not deterministic).
import zlib from "node:zlib";
import { canonical } from "./chain.js";
import { BUNDLE_TOOL, bundleSpecHash, verifyBundleEnvelope } from "./bundle.js";

export const THRESHOLDS = { imageHammingMax: 10, imageColorMax: 24, imageSsimMin: 0.6, imageDetailMin: 0.7, imageDetailMax: 1.43, imageAlphaMax: 24, imageAlphaSsimMin: 0.6, textCosineMin: 0.5, textContentF1Min: 0.5, textContentF1MinShort: 0.66, textLengthRatioMin: 0.5, textLengthRatioMax: 2, textLengthRatioFrom: 80 };
// H3 (t245u): trigram cosine alone matched any fluent English: a generic filler answer scored 0.50-0.54 against a real one
// and passed at temperature 0, and unrelated text passed the 0.3 bar used for temperature > 0. Text now has to share real
// content with the verifier's answer: stopword-stripped, lightly stemmed content words that are NOT in the prompt (so a
// prompt echo shares nothing), content-word F1 >= 0.5 (short answers of <= 3 content words: >= 0.66), plus the trigram
// cosine >= 0.5 and a length ratio of 0.5x..2x (from 80 chars). Sampled output (temperature > 0) is never claimed as a
// text match: the verdict says "not-verifiable" (see judge).
// Trigram cosine ignores length: a cut-short answer (~20% of the text) or one padded by repeating itself still
// scores >= 0.5, so text results must also be within 0.25x..4x of the verifier's length (when that is >= 80 chars).

// ---------------------------------------------------------------- PNG decode (8-bit gray/RGB/RGBA)
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let off = 8, w = 0, h = 0, depth = 0, ctype = 0, interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") ({ w, h, depth, ctype, interlace } = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], ctype: data[9], interlace: data[12] });
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ctype];
  if (depth !== 8 || !ch || interlace) throw new Error(`unsupported PNG (depth ${depth}, type ${ctype}, interlace ${interlace})`);
  if (w * h > 16e6) throw new Error("PNG too large");
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (w * ch + 1) * h + 1 });
  const stride = w * ch;
  const out = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let p = src[i];
      if (f === 1) p += a;
      else if (f === 2) p += b;
      else if (f === 3) p += (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = p & 255;
    }
  }
  const rgba = (x, y) => {
    const o = (y * w + x) * ch;
    if (ch === 4) return [out[o], out[o + 1], out[o + 2], out[o + 3]];
    if (ch === 2) return [out[o], out[o], out[o], out[o + 1]]; // gray + alpha
    if (ch >= 3) return [out[o], out[o + 1], out[o + 2], 255];
    return [out[o], out[o], out[o], 255];
  };
  const rgb = (x, y) => rgba(x, y).slice(0, 3);
  const alpha = (x, y) => rgba(x, y)[3];
  return { width: w, height: h, rgb, alpha, hasAlpha: ch === 2 || ch === 4 };
}

// Box-average resample to gw x gh, RGB.
function thumb(img, gw, gh) {
  const t = [];
  for (let gy = 0; gy < gh; gy++)
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * img.width) / gw), x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * img.width) / gw));
      const y0 = Math.floor((gy * img.height) / gh), y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * img.height) / gh));
      const s = [0, 0, 0];
      let n = 0;
      const step = Math.max(1, Math.floor((x1 - x0) / 8));
      for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) { const p = img.rgb(x, y); s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; n++; }
      t.push(s.map((v) => v / n));
    }
  return t;
}
export function dHash(img) {
  const t = thumb(img, 9, 8).map(([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b);
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (t[y * 9 + x] > t[y * 9 + x + 1] ? 1n : 0n);
  return bits;
}
const popcount = (v) => { let c = 0; while (v) { c += Number(v & 1n); v >>= 1n; } return c; };
// SWEEP-J2: the 9x8 dHash and 8x8 colour grid only see a thumbnail, so a 72x64 draft blown up to full size passed. The judge
// now also compares the images at 128x128 (mean SSIM over 8x8 windows, luma) and their fine detail at up to 256x256
// (gradient energy ratio): a low-resolution or low-step draft loses the detail an honest render of the same seed has.
function grayGrid(img, gw, gh) {
  const g = new Float64Array(gw * gh);
  const sx = Math.max(1, Math.floor(img.width / gw / 4)), sy = Math.max(1, Math.floor(img.height / gh / 4)); // <= 16 samples per cell
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * img.height) / gh), y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * img.height) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * img.width) / gw), x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * img.width) / gw));
      let s = 0, n = 0;
      for (let y = y0; y < y1; y += sy) for (let x = x0; x < x1; x += sx) { const p = img.rgb(x, y); s += 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]; n++; }
      g[gy * gw + gx] = s / n;
    }
  }
  return g;
}
function alphaGrid(img, gw, gh) {
  const g = new Float64Array(gw * gh);
  const sx = Math.max(1, Math.floor(img.width / gw / 4)), sy = Math.max(1, Math.floor(img.height / gh / 4));
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * img.height) / gh), y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * img.height) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * img.width) / gw), x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * img.width) / gw));
      let s = 0, n = 0;
      for (let y = y0; y < y1; y += sy) for (let x = x0; x < x1; x += sx) { s += img.alpha(x, y); n++; }
      g[gy * gw + gx] = s / n;
    }
  }
  return g;
}
function alphaThumb(img, gw, gh) {
  const t = [];
  for (let gy = 0; gy < gh; gy++)
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * img.width) / gw), x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * img.width) / gw));
      const y0 = Math.floor((gy * img.height) / gh), y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * img.height) / gh));
      let s = 0, n = 0;
      const step = Math.max(1, Math.floor((x1 - x0) / 8));
      for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) { s += img.alpha(x, y); n++; }
      t.push(s / n);
    }
  return t;
}
export function ssim(a, b, w, h, win = 8) {
  const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;
  let sum = 0, n = 0;
  for (let y0 = 0; y0 + win <= h; y0 += win)
    for (let x0 = 0; x0 + win <= w; x0 += win) {
      let ma = 0, mb = 0;
      for (let y = y0; y < y0 + win; y++) for (let x = x0; x < x0 + win; x++) { ma += a[y * w + x]; mb += b[y * w + x]; }
      const k = win * win;
      ma /= k; mb /= k;
      let va = 0, vb = 0, cov = 0;
      for (let y = y0; y < y0 + win; y++) for (let x = x0; x < x0 + win; x++) { const da = a[y * w + x] - ma, db = b[y * w + x] - mb; va += da * da; vb += db * db; cov += da * db; }
      va /= k - 1; vb /= k - 1; cov /= k - 1;
      sum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      n++;
    }
  return n ? sum / n : 1;
}
function detailEnergy(g, w, h) {
  let e = 0;
  for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) e += Math.abs(g[y * w + x + 1] - g[y * w + x]) + Math.abs(g[(y + 1) * w + x] - g[y * w + x]);
  return e / ((w - 1) * (h - 1));
}
export function compareImages(aB64, bB64) {
  const A = decodePng(Buffer.from(aB64, "base64")), B = decodePng(Buffer.from(bB64, "base64"));
  const hamming = popcount(dHash(A) ^ dHash(B));
  const ta = thumb(A, 8, 8), tb = thumb(B, 8, 8);
  let d = 0;
  for (let i = 0; i < 64; i++) for (let c = 0; c < 3; c++) d += Math.abs(ta[i][c] - tb[i][c]);
  const color = d / 192;
  const S = 128, D = Math.min(256, A.width, A.height, B.width, B.height);
  const s = ssim(grayGrid(A, S, S), grayGrid(B, S, S), S, S);
  const ea = detailEnergy(grayGrid(A, D, D), D, D), eb = detailEnergy(grayGrid(B, D, D), D, D);
  const detail = eb > 0.5 ? ea / eb : ea > 0.5 ? 99 : 1; // provided / verifier (flat images: 1)
  // BUG-072: RGB metrics ignore transparency. For remove_background the alpha mask is the result, so a fully
  // transparent copy of the verifier image must not score as a match. RGB / gray images are treated as opaque.
  const aa = alphaThumb(A, 8, 8), ba = alphaThumb(B, 8, 8);
  let ad = 0;
  for (let i = 0; i < 64; i++) ad += Math.abs(aa[i] - ba[i]);
  const alpha = ad / 64;
  const as = ssim(alphaGrid(A, S, S), alphaGrid(B, S, S), S, S);
  return { hamming, color: Math.round(color * 10) / 10, ssim: Math.round(s * 1000) / 1000, detail: Math.round(detail * 100) / 100, alpha: Math.round(alpha * 10) / 10, alphaSsim: Math.round(as * 1000) / 1000, sizeMatch: A.width === B.width && A.height === B.height };
}

// ---------------------------------------------------------------- text
function trigrams(s) {
  const m = new Map();
  const t = ` ${String(s).toLowerCase().replace(/\s+/g, " ").trim()} `;
  for (let i = 0; i + 3 <= t.length; i++) m.set(t.slice(i, i + 3), (m.get(t.slice(i, i + 3)) || 0) + 1);
  return m;
}
export function textSimilarity(a, b) {
  const A = trigrams(a), B = trigrams(b);
  let dot = 0, na = 0, nb = 0;
  for (const [k, v] of A) { na += v * v; if (B.has(k)) dot += v * B.get(k); }
  for (const v of B.values()) nb += v * v;
  return na && nb ? dot / Math.sqrt(na * nb) : a === b ? 1 : 0;
}

const STOPWORDS = new Set(("a an the and or but if then else so because as of at by for with about against between into through during before after above below to from up down in out on off over under again further once here there when where why how all any both each few more most other some such no nor not only own same than too very can could will would shall should may might must just now also even still yet ever is are was were be been being am have has had having do does did doing done i me my mine myself we us our ours you your yours he him his she her hers it its itself they them their theirs what which who whom whose this that these those there's it's i'm don't doesn't isn't aren't can't won't let lets get gets got make makes made thing things way ways many much lot lots one ones something anything everything nothing someone really quite rather often usually generally overall general important question answer answers several various different factor factors aspect aspects simple complex topic depends depend however therefore thus well like see seen look looks good great sure okay yes").split(" "));
function stem(w) {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("ly")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}
export function contentWords(s) {
  const out = new Set();
  for (const w of String(s || "").toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) || []) {
    const x = w.replace(/'s$/, "");
    if (!STOPWORDS.has(x) && (x.length > 1 || /\d/.test(x))) out.add(stem(x));
  }
  return out;
}
function promptText(args) {
  const m = args && Array.isArray(args.messages) ? args.messages : [];
  return m.map((x) => (x && typeof x.content === "string" ? x.content : "")).join(" ") + " " + String((args && (args.prompt || args.input || args.text)) || "");
}
/** Content-word overlap of two answers, ignoring words that come from the prompt: { f1, a, b, shared }. */
export function contentOverlap(provided, mine, prompt = "") {
  const P = contentWords(prompt);
  const A = new Set([...contentWords(provided)].filter((w) => !P.has(w)));
  const B = new Set([...contentWords(mine)].filter((w) => !P.has(w)));
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  const f1 = A.size + B.size ? (2 * shared) / (A.size + B.size) : 0;
  return { f1, a: A.size, b: B.size, shared };
}

/**
 * SWEEP-J1: does the result honestly say the provider's time budget capped it? llm_chat only, finish_reason "length", a cap of
 * 64..(asked-1) tokens (64 is timeBudgetTokens' floor) and at least one character per capped token of text. A provider that
 * cut its answer short without hitting a cap gets no prefix comparison.
 */
export function cappedTokens(tool, args, provided) {
  if (tool !== "llm_chat" || !provided || provided.finish_reason !== "length") return 0;
  const cap = provided.max_tokens_capped;
  const asked = Number(args && args.max_tokens) || 32768;
  if (!Number.isInteger(cap) || cap < 64 || cap >= asked) return 0;
  return typeof provided.text === "string" && provided.text.trim().length >= cap ? cap : 0;
}
const cappedOk = (tool, args, provided) => cappedTokens(tool, args, provided) > 0;
/** Is the provider's result an honest answer to (tool, args)? `mine` is the verifier's re-run. */

function validToolCalls(tc) {
  return Array.isArray(tc) && tc.length > 0 && tc.every((c) => c && c.type === "function" && c.function && typeof c.function.name === "string" && c.function.name.length > 0 && typeof c.function.arguments === "string");
}
function canonicalToolCalls(tc) {
  return tc.map((c) => {
    let parsed;
    try { parsed = JSON.parse(c.function.arguments); } catch { parsed = c.function.arguments; }
    return { name: c.function.name, arguments: parsed };
  });
}
export function judge(tool, args, provided, mine, th = THRESHOLDS) {
  if (tool === BUNDLE_TOOL) {
    const tasks = Array.isArray(args && args.tasks) ? args.tasks : [];
    const sh = bundleSpecHash(tasks);
    const env = verifyBundleEnvelope(sh, tasks.length, provided);
    if (!env.ok) return { providerCorrect: false, verifiable: true, method: "bundle-envelope", detail: env.reason };
    const mineResults = Array.isArray(mine && mine.results) ? mine.results : [];
    if (mineResults.length !== tasks.length) return { providerCorrect: false, verifiable: false, method: "bundle-rerun", detail: "verifier re-run task count mismatch" };
    const perTask = [];
    for (let i = 0; i < tasks.length; i++) {
      const v = judge(tasks[i].tool, tasks[i].args, provided.results[i], mineResults[i], th);
      perTask.push({ index: i, tool: tasks[i].tool, ...v });
      if (v.verifiable === false) return { providerCorrect: false, verifiable: false, method: "bundle", failedIndex: i, detail: `task #${i} (${tasks[i].tool}) not verifiable: ${v.detail}`, perTask };
      if (!v.providerCorrect) return { providerCorrect: false, verifiable: true, method: "bundle", failedIndex: i, detail: `task #${i} (${tasks[i].tool}) failed verification: ${v.detail}`, perTask };
    }
    return { providerCorrect: true, verifiable: true, method: "bundle", detail: `all ${tasks.length} tasks verified`, perTask };
  }
  if (!provided || typeof provided !== "object") return { providerCorrect: false, method: "missing", detail: "no result" };
  // The model is pinned in the job args (part of the on-chain specHash): a result labelled with a
  // different model is wrong outright; a mislabelled swap is caught by the comparison below.
  if (args && args.model && provided.model && provided.model !== args.model) return { providerCorrect: false, method: "model", detail: `result is from ${provided.model}, job pinned ${args.model}` };
  if (tool === "run_cpu_task") {
    const same = canonical(provided) === canonical(mine);
    return { providerCorrect: same, method: "exact", detail: same ? "identical output" : "outputs differ" };
  }
  if (provided.type === "image" || mine.type === "image") {
    if (provided.type !== "image" || !provided.base64) return { providerCorrect: false, method: "phash", detail: "not an image" };
    try {
      const c = compareImages(provided.base64, mine.base64);
      // SWEEP-J2: market jobs run the built-in workflow only (workflowsDir is ignored); a result that names another workflow is wrong
      if (provided.workflow && mine.workflow && provided.workflow !== mine.workflow) return { providerCorrect: false, method: "workflow", detail: `result made with workflow ${String(provided.workflow).slice(0, 24)}, the built-in one is ${String(mine.workflow).slice(0, 24)}` };
      const alphaMax = th.imageAlphaMax ?? THRESHOLDS.imageAlphaMax, alphaSsimMin = th.imageAlphaSsimMin ?? THRESHOLDS.imageAlphaSsimMin;
      const okay = c.sizeMatch && c.hamming <= th.imageHammingMax && c.color <= th.imageColorMax && c.ssim >= th.imageSsimMin && c.detail >= th.imageDetailMin && c.detail <= th.imageDetailMax && c.alpha <= alphaMax && c.alphaSsim >= alphaSsimMin;
      return { providerCorrect: okay, method: "dhash+color+ssim+detail+alpha", detail: `hamming ${c.hamming}/64 (max ${th.imageHammingMax}), colour distance ${c.color} (max ${th.imageColorMax}), SSIM ${c.ssim} (min ${th.imageSsimMin}), detail ratio ${c.detail} (${th.imageDetailMin}..${th.imageDetailMax}), alpha distance ${c.alpha} (max ${alphaMax}), alpha SSIM ${c.alphaSsim} (min ${alphaSsimMin}), size ${c.sizeMatch ? "same" : "different"}` };
    } catch (e) {
      return { providerCorrect: false, method: "phash", detail: "undecodable image: " + e.message };
    }
  }
  if (provided.type === "text" || mine.type === "text") {
    const pl = provided.type === "text" && typeof provided.text === "string" ? provided.text.trim().length : 0, ml = typeof mine.text === "string" ? mine.text.trim().length : 0;
    const pHasTools = tool === "llm_chat" && validToolCalls(provided.tool_calls);
    const mHasTools = tool === "llm_chat" && validToolCalls(mine.tool_calls);
    // H3: sampled output (llm_chat with temperature > 0) differs run to run, so no comparison can tell an honest answer from
    // plausible junk. It is marked not verifiable and NOT judged by similarity: only a missing / empty / non-text result is
    // provider-wrong; anything else stands (the provider cannot be shown wrong). Buyers who need a checkable answer buy at
    // temperature 0.
    if (tool === "llm_chat" && Number(args && args.temperature) > 0) {
      const okSampled = pl > 0 || pHasTools;
      return { providerCorrect: okSampled, verifiable: false, method: "not-verifiable", detail: okSampled ? "sampled output (temperature > 0) cannot be checked by comparison; no text match is claimed" : "empty or non-text result" };
    }
    if (!pl && !pHasTools) return { providerCorrect: false, verifiable: true, method: "content-overlap", detail: "empty or non-text result" };
    if (pHasTools || mHasTools) {
      if (!pHasTools || !mHasTools) return { providerCorrect: false, verifiable: true, method: "tool-calls", detail: "tool_calls presence mismatch" };
      const sameTools = canonical(canonicalToolCalls(provided.tool_calls)) === canonical(canonicalToolCalls(mine.tool_calls));
      if (!sameTools) return { providerCorrect: false, verifiable: true, method: "tool-calls", detail: "tool_calls differ from verifier re-run" };
      if (!pl && !ml) return { providerCorrect: true, verifiable: true, method: "tool-calls", detail: "tool_calls match verifier re-run" };
    }
    // SWEEP-J1: the provider's own time budget (GPU-3) may cap max_tokens; the answer then stops early (finish_reason
    // "length", max_tokens_capped set). The verifier re-runs with the same cap (provider.verifyJob), and the judge compares
    // only the matching prefix of a longer re-run, so an honest slow provider is not failed by the length rule.
    let mineText = typeof mine.text === "string" ? mine.text : "";
    let ml2 = ml, capped = false;
    if (cappedOk(tool, args, provided) && ml > pl) {
      mineText = mineText.trim().slice(0, Math.ceil(pl * 1.15));
      ml2 = mineText.length;
      capped = true;
    }
    const sim = textSimilarity(provided.text, mineText);
    const ov = contentOverlap(provided.text, mineText, promptText(args));
    const short = ov.b <= 3;
    const f1Min = short ? th.textContentF1MinShort : th.textContentF1Min;
    const ratio = ml2 ? pl / ml2 : 1;
    const lengthOk = ml2 < th.textLengthRatioFrom || (ratio >= th.textLengthRatioMin && ratio <= th.textLengthRatioMax);
    const cosOk = short || sim >= th.textCosineMin;
    const ok = ov.b > 0 ? ov.f1 >= f1Min && cosOk && lengthOk : sim >= 0.9 && lengthOk; // verifier answer with no own content words (e.g. it repeats the prompt): near-identical text only
    return { providerCorrect: ok, verifiable: true, method: "content-overlap", detail: `content-word F1 ${ov.f1.toFixed(2)} (min ${f1Min}; ${ov.shared} shared of ${ov.a}/${ov.b}), trigram cosine ${sim.toFixed(2)}${short ? "" : ` (min ${th.textCosineMin})`}, length ratio ${ratio.toFixed(2)}${lengthOk ? "" : ` (outside ${th.textLengthRatioMin}..${th.textLengthRatioMax})`}${capped ? `; provider capped at ${provided.max_tokens_capped} tokens: compared with the first ${ml2} chars of the re-run` : ""}` };
  }
  const same = canonical(provided) === canonical(mine);
  return { providerCorrect: same, method: "exact", detail: same ? "identical" : "differ" };
}
