import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nodeConfig } from "../src/context.js";

test("nodeConfig: chain.json bootstrap is the default; COD_BOOTSTRAP and node.json override it", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cod-nc-"));
  const chain = path.join(d, "chain.json");
  const relay = "/dns4/relay.example.com/tcp/443/wss/p2p/12D3KooWJWtqFRtKfCPkba1wtyBU7WWDi3D1aj6qioTx15RQGsFR";
  fs.writeFileSync(chain, JSON.stringify({ bootstrap: [relay] }));
  const env = { COD_NODE_HOME: d, COD_CHAIN_FILE: chain };
  assert.deepStrictEqual(nodeConfig(env).bootstrap, [relay]);
  assert.deepStrictEqual(nodeConfig({ ...env, COD_BOOTSTRAP: "/ip4/1.2.3.4/tcp/1/p2p/x" }).bootstrap, ["/ip4/1.2.3.4/tcp/1/p2p/x"]);
  fs.writeFileSync(path.join(d, "node.json"), JSON.stringify({ bootstrap: ["/ip4/9.9.9.9/tcp/1/p2p/y"] }));
  assert.deepStrictEqual(nodeConfig(env).bootstrap, ["/ip4/9.9.9.9/tcp/1/p2p/y"]);
  assert.deepStrictEqual(nodeConfig({ COD_NODE_HOME: d, COD_CHAIN_FILE: path.join(d, "none.json") }).bootstrap, ["/ip4/9.9.9.9/tcp/1/p2p/y"]);
});
