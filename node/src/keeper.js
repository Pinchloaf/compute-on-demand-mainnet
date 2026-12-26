// C-05 (FIX-PLAN lane N1): a verifier draw that nobody completes within 256 blocks used to be completed LATER by the
// party that profits from a stale seed: assignVerifier() with blockhash(seedBlock) == 0 withdraws the challenge and pays
// the provider (an appeal lapses). The provider only drew for its own jobs, and the buyer gave up after 60 s.
//
// DrawKeeper: any node with a wallet (every provider / verifier, the starter's relayer) watches VerifierDrawPending on
// the escrow and the appeals contract and completes pending draws while the seed is still fresh (age 1..MAX_DRAW_AGE
// blocks). Each keeper waits a small per-wallet number of blocks first (jitter) so that not every node sends the same
// transaction; a draw that someone else already made is skipped by the static call (no gas spent). Stale draws are
// NOT called while STALE_DRAW_IS_HARMFUL (see dispute-adapter.js; lane C re-seed changes this).
import { pendingDraw, drawEvents, callDraw, MAX_DRAW_AGE, staleDrawHarmful, isSequencerGrace } from "./dispute-adapter.js";

export class DrawKeeper {
  /**
   * @param o.chain provider; o.c contracts (with a signer); o.gas GasRouter or null (c's signer pays)
   * @param o.address this wallet (jitter seed); o.jitterBlocks max extra wait (default 3; 0 on anvil tests)
   */
  constructor({ chain, c, gas = null, address = "", log = () => {}, jitterBlocks = Number(process.env.COD_KEEPER_JITTER ?? 3), lookback = 300, maxAge = MAX_DRAW_AGE }) {
    Object.assign(this, { chain, c, gas, log, lookback, maxAge });
    const h = [...String(address).toLowerCase()].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
    this.delay = 1 + (jitterBlocks > 0 ? h % (jitterBlocks + 1) : 0);
    this.watch = new Map(); // "kind:id" -> { kind, id, seedBlock }
    this.next = null; // next block to scan
    this.stats = { drawn: 0, skipped: 0, stale: 0, errors: 0 };
    this.busy = false;
  }
  key(kind, id) {
    return kind + ":" + String(id);
  }
  /** Also watch a draw we know about without scanning (e.g. our own challenge). */
  add(kind, id, seedBlock = 0) {
    this.watch.set(this.key(kind, id), { kind, id: BigInt(id), seedBlock });
  }
  async tick() {
    if (this.busy) return { ...this.stats, watching: this.watch.size };
    this.busy = true;
    try {
      const head = await this.chain.getBlockNumber();
      const from = this.next ?? Math.max(0, head - this.lookback);
      if (head >= from) {
        for (const e of await drawEvents(this.c, from, head)) this.watch.set(this.key(e.kind, e.id), e);
        this.next = head + 1;
      }
      while (this.watch.size > 2000) this.watch.delete(this.watch.keys().next().value);
      for (const [k, w] of [...this.watch]) {
        let cur;
        try {
          cur = await pendingDraw(this.c, w.kind, w.id);
        } catch {
          continue; // RPC hiccup: try next tick
        }
        if (!cur) { this.watch.delete(k); continue; }
        const age = head - cur.seedBlock;
        if (age < this.delay) continue; // seed not mined yet / give the parties a moment
        if (staleDrawHarmful(this.c) && age > this.maxAge) {
          this.stats.stale++;
          this.watch.delete(k);
          this.log("[keeper] " + k + ": draw is " + age + " blocks old (seed expired); not calling it (it would withdraw / lapse)");
          continue;
        }
        try {
          await callDraw(this.c, this.gas, cur.kind, cur.id);
          this.stats.drawn++;
          this.watch.delete(k);
          this.log("[keeper] drew the verifier for " + k + " (" + age + " blocks after the seed)");
        } catch (e) {
          const m = String(e.shortMessage || e.message);
          if (/no draw pending|draw next block/.test(m)) this.stats.skipped++;
          else if (isSequencerGrace(e)) this.stats.retryLater = (this.stats.retryLater || 0) + 1; // C-16: keep watching, retry next tick
          else { this.stats.errors++; this.log("[keeper] " + k + ": " + m.slice(0, 160)); }
        }
      }
      return { ...this.stats, watching: this.watch.size };
    } finally {
      this.busy = false;
    }
  }
}
