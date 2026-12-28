// Open Bids table: a countdown tick must not rebuild the table (Issue #9 UI report: selecting a price was lost every tick).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const app = fs.readFileSync(path.join(root, "node/src/dashboard/app.js"), "utf8");

// Minimal DOM: enough of document/element for table(); replaceChildren() counts full rebuilds.
function makeDom() {
  let rebuilds = 0;
  class E {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this._text = ""; this.colSpan = 1; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text; }
    append(...c) { this.children.push(...c); }
    replaceChildren(...c) { rebuilds++; this.children = [...c]; }
    querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (c.tag === sel) out.push(c); walk(c); } }; walk(this); return out; }
  }
  const tables = {};
  const document = {
    getElementById: (id) => (tables[id] ||= new E("table")),
    createElement: (tag) => new E(tag),
  };
  return { document, tables, rebuilds: () => rebuilds };
}

function loadTable(document) {
  const start = app.indexOf("const el =");
  const end = app.indexOf("function dl(");
  assert.ok(start > 0 && end > start);
  return vm.runInNewContext(app.slice(start, end) + "\ntable", { document, Node: class Node {}, $: (id) => document.getElementById(id) });
}

const head = ["bid", "job type", "max price", "list price", "trusted only", "expires in"];
const row = (id, price, exp) => [id, "llm_chat", price, "$0.001", "no", exp + "s"];
const bodyRows = (t) => t.children.slice(1);
const cell = (t, r, c) => bodyRows(t)[r].children[c];

test("open bids: countdown tick updates only the countdown cell and keeps the other cells' DOM nodes", () => {
  const dom = makeDom();
  const table = loadTable(dom.document);
  table("bids", head, [row("aaaa", "$0.0042", 30), row("bbbb", "$0.0021", 12)], { volatile: [5] });
  const t = dom.tables.bids;
  const before = bodyRows(t).map((tr) => [...tr.children]);
  const rebuildsBefore = dom.rebuilds();

  table("bids", head, [row("aaaa", "$0.0042", 29), row("bbbb", "$0.0021", 11)], { volatile: [5] });
  assert.equal(dom.rebuilds(), rebuildsBefore, "countdown-only change must not call replaceChildren");
  bodyRows(t).forEach((tr, r) => tr.children.forEach((td, c) => assert.equal(td, before[r][c], "cell node kept")));
  assert.equal(cell(t, 0, 5).textContent, "29s");
  assert.equal(cell(t, 1, 5).textContent, "11s");
  assert.equal(cell(t, 0, 2).textContent, "$0.0042");

  table("bids", head, [row("aaaa", "$0.0042", 29), row("bbbb", "$0.0021", 11)], { volatile: [5] });
  assert.equal(dom.rebuilds(), rebuildsBefore, "identical poll changes nothing");
});

test("open bids: a price, identity, order or row-count change still rebuilds the table", () => {
  const dom = makeDom();
  const table = loadTable(dom.document);
  table("bids", head, [row("aaaa", "$0.0042", 30), row("bbbb", "$0.0021", 12)], { volatile: [5] });
  let n = dom.rebuilds();
  table("bids", head, [row("aaaa", "$0.0050", 29), row("bbbb", "$0.0021", 11)], { volatile: [5] });
  assert.equal(dom.rebuilds(), n + 1, "price change rebuilds");
  assert.equal(cell(dom.tables.bids, 0, 2).textContent, "$0.0050");
  n = dom.rebuilds();
  table("bids", head, [row("bbbb", "$0.0021", 10), row("aaaa", "$0.0050", 28)], { volatile: [5] });
  assert.equal(dom.rebuilds(), n + 1, "reorder rebuilds");
  assert.equal(cell(dom.tables.bids, 0, 0).textContent, "bbbb");
  n = dom.rebuilds();
  table("bids", head, [row("bbbb", "$0.0021", 9)], { volatile: [5] });
  assert.equal(dom.rebuilds(), n + 1, "row removed rebuilds");
  n = dom.rebuilds();
  table("bids", head, [], { volatile: [5] });
  assert.equal(dom.rebuilds(), n + 1, "empty rebuilds");
  assert.equal(cell(dom.tables.bids, 0, 0).textContent, "none");
});

test("other tables keep the identical-poll skip and rebuild on any change", () => {
  const dom = makeDom();
  const table = loadTable(dom.document);
  table("jobs", ["a", "b"], [["x", "1"]]);
  const n = dom.rebuilds();
  table("jobs", ["a", "b"], [["x", "1"]]);
  assert.equal(dom.rebuilds(), n);
  table("jobs", ["a", "b"], [["x", "2"]]);
  assert.equal(dom.rebuilds(), n + 1);
});

test("render() marks the expires-in column of the Open Bids table as volatile", () => {
  assert.match(app, /table\("bids",[^\n]*\{ volatile: \[5\] \}\);/);
});
