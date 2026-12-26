# Public MCP distribution (Phase 6): prepared, not published

Status on 2026-12-26: the files below are prepared in the repository. **Nothing has been published** to npm, the Official MCP Registry or Glama, and nothing here publishes anything by itself.

## What is prepared

| File | Purpose |
| --- | --- |
| `package.json` (repo root) | The npm package `compute-on-demand` (version kept equal to `node/package.json`). `bin.compute-on-demand` = `node/src/easy/cli.js`, so `npx -y compute-on-demand mcp` starts the LM Studio MCP server. `files` whitelists only the runtime files the easy app needs (the same set the Windows release ships, plus `hub/assets/` for canary jobs and `installer/windows/seller-hidden.vbs` for the Windows start-at-login seller), with exclusions for tests, `.env`, wallets, keys and `node_modules`. Runtime dependencies are copied from `node/package.json`. |
| `server.json` | Official MCP Registry entry `io.github.pinchloaf/compute-on-demand`: one stdio npm package (`compute-on-demand`, same version), started with the `mcp` argument. |
| `glama.json` | Glama listing metadata, maintainer `Pinchloaf`. |
| `README.md` "Install in LM Studio" | One-click `lmstudio://add_mcp` link and the manual `mcp.json` entry. |
| `node/test/distribution-metadata.test.js` | Checks that these files agree (names, versions, bin, whitelist, link payload) and that `npm pack --dry-run` is clean. |

`node/package.json` (`cod-node`) stays private and unchanged; it is the internal node package, not the published one.

## Before publishing (needs Darren)

1. **License.** The repository has no LICENSE file, so `package.json` says `"license": "UNLICENSED"`. Pick a license, add the LICENSE file and set the field before publishing.
2. **Publish guard.** `package.json` keeps `"private": true` so an accidental `npm publish` fails. Remove it only when publishing on purpose.
3. **Network.** The package ships the committed `network.json`, which is the Base Sepolia testnet today. A mainnet npm release must be packed from the clean mainnet repository with the mainnet `network.json` (`"releaseChannel": "mainnet"`, `networks/base/chain.json`), the same way `scripts/build-release.mjs --mainnet` builds the mainnet zip.
4. **Repository URL.** `server.json` and `package.json` point at `https://github.com/Pinchloaf/compute-on-demand`. If the clean mainnet repository gets another name, update both (and the README link) to it.
5. **npm account.** Publishing needs Darren's npm login with 2FA; the name `compute-on-demand` was unclaimed on npmjs.org on 2026-12-26.

## Publishing steps (later, only with Darren's go-ahead)

1. npm, from the repository root after the checks above:
   ```bash
   npm pack --dry-run          # review the file list
   npm publish --access public
   ```
2. Official MCP Registry (after the npm version exists). The registry checks that the npm package's `mcpName` equals the server name, and `io.github.pinchloaf/*` needs a GitHub login as Pinchloaf:
   ```bash
   mcp-publisher login github
   mcp-publisher publish
   ```
3. Glama: add the GitHub repository on glama.ai; it reads `glama.json`.
4. Then the README "Add to LM Studio" link works for users.

Check locally at any time: `cd node && node --test test/distribution-metadata.test.js`.
