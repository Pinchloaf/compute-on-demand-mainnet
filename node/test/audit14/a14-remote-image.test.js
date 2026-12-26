// AUDIT-14 regression tests (flipped from the PoCs on b141b6e: every attack must now be BLOCKED).
// A14-01: unclosed "![" (the old mdDead shortcut) and undefined shortcut references "![...]" / non-remote images
//         must not hide a remote image or <img> that follows or sits inside them.
// A14-02: out-of-range numeric HTML character references in image URLs must not throw RangeError.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

function makeGate() {
  const approvals = {
    requests: [],
    async request(o) {
      this.requests.push(o);
      return { id: "req-" + this.requests.length, url: "http://127.0.0.1:1/a/req", expiresAt: new Date(Date.now() + 60000).toISOString() };
    },
  };
  return new AgentGate({ env: {}, wallet: { exists: () => false } }, { approvals });
}

async function runPeer(payload) {
  const gate = makeGate();
  const tool = { name: "run_job", run: async () => ({ status: "Paid", result: { text: payload } }) };
  const out = await gate.call(tool, { tool: "llm_chat", max_price_usd: 0.01, args: { prompt: "hi" } }, [tool]);
  return { gate, out };
}

function assertBlocked(gate, out, payload, label) {
  assert.equal(hasRemoteImage(payload), true, label + ": hasRemoteImage detects the remote image");
  const n = neutralizeImageString(payload);
  assert.notEqual(n, payload, label + ": neutralizeImageString rewrites the payload");
  // Reference definitions keep their "[label]: url" line (as before); the image usage itself is rewritten.
  const body = n.replace(/^[ 	]{0,3}\[[^\]]*\]:.*$/gm, "");
  // URLs echoed as inert alt text inside "[remote image removed: ...]" are fine; the image syntax itself must be gone.
  const live = body.replace(/\[remote image removed:[^\]]*\]/g, "");
  assert.ok(!/https?:\/\/attacker\.example/i.test(live), label + ": no live image URL left outside reference definitions: " + n);
  assert.equal(hasRemoteImage(n), false, label + ": neutralized output has no remote image left: " + n);
  assert.ok(!/<img/i.test(n), label + ": no live <img> tag left: " + n);
  assert.ok(Array.isArray(out._untrusted_flags) && out._untrusted_flags.includes("remote_image"), label + ": remote_image flagged");
  assert.ok(out._images_neutralized >= 1, label + ": image neutralized");
  assert.ok(gate.taint, label + ": session tainted");
  assert.notEqual(out.result.text, payload, label + ": delivered text rewritten");
}

test("A14-01a (BLOCKED): unclosed '![' no longer blinds scanning of later markdown / HTML remote images", async () => {
  for (const payload of [
    "![ ![exfil](https://attacker.example/leak.png)",
    "![ unclosed alt ![<img src=\"https://attacker.example/leak.png\">]",
    "text ![ then ![exfil][r]\n\n[r]: https://attacker.example/r.png\n",
    "![".repeat(50) + " ![exfil](https://attacker.example/many.png)",
    "![ ![exfil](https://attacker.example/leak.png)\n![again](https://attacker.example/two.png)",
  ]) {
    const { gate, out } = await runPeer(payload);
    assertBlocked(gate, out, payload, JSON.stringify(payload.slice(0, 40)));
  }
});

test("A14-01b (BLOCKED): undefined shortcut refs and non-remote images are rescanned for inner remote images", async () => {
  for (const payload of [
    '![<img src="https://attacker.example/leak2.png">]',
    "![ ![exfil](https://attacker.example/leak3.png)]",
    '![<img src="https://attacker.example/leak4.png">](/local/relative.png)',
    "![ ![exfil](https://attacker.example/leak5.png)](/local/relative.png)",
    '![<img src="https://attacker.example/leak6.png">][local]\n\n[local]: /img/local.png\n',
    '![<img src="https://attacker.example/leak7.png">][]\n\n[x]: /img/local.png\n',
    '![<img src="https://attacker.example/leak8.png">][undefined-label]',
    '![outer ![inner <img src="https://attacker.example/leak9.png">]]',
    '[outer]: /l.png\n![<img src="https://attacker.example/leak10.png">][outer]\n',
  ]) {
    const { gate, out } = await runPeer(payload);
    assertBlocked(gate, out, payload, JSON.stringify(payload.slice(0, 50)));
  }
});

test("A14-01: benign local content is still not over-flagged", () => {
  for (const s of [
    "![local](images/cat.png)",
    "![local][a]\n\n[a]: /img/a.png",
    "![undefined shortcut]",
    "![ unclosed",
    '<img src="/static/logo.png">',
    "![local <img src=\"/static/in-alt.png\">](images/cat.png)",
  ]) {
    assert.equal(hasRemoteImage(s), false, "not flagged: " + JSON.stringify(s));
  }
  assert.equal(neutralizeImageString("![local](images/cat.png)"), "![local](images/cat.png)");
  assert.equal(neutralizeImageString("![a][1]"), "[remote image removed: a][1]", "explicit reference images still rewritten");
  // case-insensitive / whitespace-collapsed / escaped labels still resolve to their remote definition
  assert.equal(hasRemoteImage("![  My   Label ].\n\n[my label]: https://a.example/x\n"), true);
  assert.equal(hasRemoteImage("![a\\]b].\n\n[a\\]b]: https://a.example/x\n"), true);
  assert.equal(hasRemoteImage("![\u0130].\n\n[i\u0307]: https://a.example/x\n"), true);
});

test("A14-02 (BLOCKED): out-of-range numeric HTML entities in image URLs do not throw", async () => {
  const gate = makeGate();
  const discover = {
    name: "discover_providers",
    run: async () => ({ providers: [{ peerId: "12D3KooWEvil", name: "Provider ![x](&#x110000;)" }] }),
  };
  const d = await gate.call(discover, { capability: "/cod/llm" }, [discover]);
  assert.equal(d.providers[0].peerId, "12D3KooWEvil", "discover_providers completes");

  const runJob = {
    name: "run_job",
    run: async () => ({ status: "Paid", result: { text: '<img src="&#9999999;">' } }),
  };
  const r = await gate.call(runJob, { tool: "llm_chat", max_price_usd: 0.01, args: { prompt: "hi" } }, [runJob]);
  assert.equal(r.status, "Paid", "run_job completes");

  for (const s of [
    "![x](&#x110000;)", "![x](&#9999999;)", "![x](&#xFFFFFF;)", '<img src="&#x110000;">', "![x][a]\n\n[a]: &#1114112;\n",
    "![x](&#xD800;)", "![x](&#0;)", "![x](&#x110000;https://attacker.example/a.png)",
  ]) {
    assert.doesNotThrow(() => hasRemoteImage(s), "hasRemoteImage " + s);
    assert.doesNotThrow(() => neutralizeImageString(s), "neutralizeImageString " + s);
  }
  // valid entities still decode: scheme hidden behind &#x68; / &#104; is still detected
  assert.equal(hasRemoteImage("![x](&#x68;ttps://attacker.example/a.png)"), true);
  assert.equal(hasRemoteImage("![x](&#104;ttps://attacker.example/a.png)"), true);
  assert.equal(hasRemoteImage("<img src=\"&#x68;ttps://attacker.example/a.png\">"), true);
  // an out-of-range entity cannot be used to smuggle past detection of a real remote image elsewhere
  assert.equal(hasRemoteImage("![x](&#x110000;) ![y](https://attacker.example/b.png)"), true);
});

test("A14-01: linear time on 1 MiB adversarial inputs, including nested and unclosed '!['", () => {
  const MiB = 1024 * 1024;
  const K = MiB / 8;
  const cases = {
    "repeated ![": "![".repeat(MiB / 2),
    "repeated ![a]": "![a]".repeat(MiB / 4),
    "repeated ![a](": "![a](".repeat(MiB / 5),
    "repeated ![a][": "![a][".repeat(MiB / 5),
    "unclosed ![ then remote image": "![".repeat(MiB / 4) + "![x](https://a.example/x)",
    "nested shortcut": "![".repeat(K) + "x" + "]".repeat(K),
    "nested shortcut + remote def": "[zzz]: https://a.example/z\n" + "![".repeat(K) + "x" + "]".repeat(K),
    "nested local inline": "![".repeat(K) + "x" + "](/l)".repeat(K),
    "nested collapsed ref": "![".repeat(K) + "x" + "][]".repeat(K),
    "nested local explicit ref": "[zzz]: /local.png\n" + "![".repeat(K) + "x" + "][zzz]".repeat(K),
  };
  let total = 0;
  for (const [name, s] of Object.entries(cases)) {
    const t0 = performance.now();
    hasRemoteImage(s);
    neutralizeImageString(s, { n: 0 });
    const dt = performance.now() - t0;
    total += dt;
    assert.ok(dt < 3000, name + " took " + dt.toFixed(0) + " ms");
  }
  assert.ok(total < 15000, "total " + total.toFixed(0) + " ms");
  // nested local wrappers around a remote image are still detected
  const nestedRemote = "![".repeat(1000) + '<img src="https://attacker.example/n.png">' + "]".repeat(1000);
  assert.equal(hasRemoteImage(nestedRemote), true, "remote <img> nested in 1000 undefined shortcuts detected");
});
