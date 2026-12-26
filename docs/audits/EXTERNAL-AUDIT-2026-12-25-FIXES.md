# External audit of 2026-12-25 (t346): fixes

12 findings, checked against 157263e. Tests: `test/audit-t346.test.cjs`, `node/test/audit-t346.test.js`, `contracts/test/AuditT346.t.sol`.

| # | Finding | Fix |
|---|---|---|
| 1 | Hosting vouchers in signature forms the escrow rejects (64-byte compact, v = 0/1) were accepted, so the claim reverted and the renter got the whole hold back | `canonicalVoucherSig` stores the 65-byte form (v = 27/28, low s) or refuses; the claim is simulated once per started minute before a command runs |
| 2 | `worker_register` took any `hubUrl` and sent it the API key and passphrase hash | Another hub needs the owner passphrase (approval page through MCP); https only, except hubs on this PC; keys are bound to the hub that issued them and never follow a redirect; the passphrase hash never leaves the PC |
| 3 | A limit of `"x"` became NaN and switched daily limits off | Limits must be finite numbers; bad saved values fall back to the owner's limit |
| 4 | Large input to a command that exits early ended the provider process (EPIPE) | Error handler on the child's stdin |
| 5 | A made-up `x-payment` header skipped the hub rate limits; one 149 KB batch returned 37.6 MB | Only a valid API key skips them; at most 20 messages per batch, each one counted |
| 6 | `drawVerifier` divided by zero when the pool was empty | Returns no verifier. **In source only: the contracts on Base Sepolia are unchanged** until the next deployment |
| 7 | The hub accepted the admin token from `.env.example` | It refuses to start with a placeholder; the example ships empty (admin API off) |
| 8 | `wallet_create` through `cod-node mcp` let an agent choose the payout address | Not accepted there; `set_payout_address` asks the owner |
| 9 | A failed permission lock on the wallet folder was silent | Warning on stderr and `permissionWarning` in the wallet results |
| 10 | The hub kept job results for ever | Removed `COD_JOB_RESULT_RETENTION_HOURS` (default 24) after the job finished |
| 11 | A malformed signed offer made the starter dashboard answer 500 | Offers are reduced to the expected shape on arrival (starter and buyer) |
| 12 | Helper and egress-proxy containers ran a bare tag | Same pinned digest as the session image |

Behaviour changes to know about:

- Hub and `cod-worker` must be updated together: a new worker no longer sends the passphrase hash that an older hub requires at registration.
- When an agent registers the PC and creates the hub account, the owner finishes it with `cod-worker owner-setup` (or any later owner action with the passphrase). Until then withdrawals, hosting and raising caps stay blocked. The one-time setup code waits in `credentials.json` (0600).
- The owner passphrase itself is sent to the owner-approved hub over https for owner actions, as before; the hub keeps its own salted hash.
- x402 buyers without an API key are now under the per-address job limit (`COD_RATE_ANON_JOBS_PER_MIN`, default 60).
