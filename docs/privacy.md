# Job privacy: what a provider can and cannot see

Status: implemented on branch `privacy-fixes` (node `seal.js`, `provider.js`, `buyer.js`; worker `privacy.cjs`). No contract changed.

**Short version.** Your prompt and result are encrypted end to end between your node and the process that runs the job, nothing readable is written to the provider's disk, and the model server is started with logging and prompt caching off. **A provider still has to read your prompt to run it**, so without confidential-compute hardware (TEE) the person who owns the machine can read it from RAM. Do not send secrets to a provider you do not trust.

## 1. Protocol

Node's built-in `crypto` only: **X25519 ECDH, HKDF-SHA256, AES-256-GCM** (`node/src/seal.js`).

Envelope: `{ v:1, alg:"x25519-hkdf-sha256-aes256gcm", kid, epk, iv, ct, tag }` (`kid` = recipient public key, `epk` = sender's ephemeral public key). The HKDF salt is `epk || kid`; the AEAD additional data names the context, so a ciphertext cannot be replayed into another job:

| payload | encrypted to | AAD |
|---|---|---|
| job arguments (run) | the provider's **single-use job key** | `args|tool|specHash` |
| arguments preview for the capacity hold (reserve, llm_chat) | the same job key (not consumed) | `reserve|tool|specHash` |
| result | the buyer's **per-job result key** | `result|jobId|resultHash` |

Flow (market path; the direct-peer path is the same with a *sealed quote* instead of the accept):

1. The provider answers a bid with a signed **accept** that now carries `jobKey` (a fresh X25519 public key; the private half exists only in that process's memory) and, only if it really has one, `attestation`.
2. The buyer pins the job locally (as before), asks for a capacity hold with `sealedArgs`, locks the escrow, then sends `run` with `sealed = seal({ args, resultKey }, jobKey)`. **There is no `args` field in the request.**
3. The provider decrypts, **deletes the job key (single use)**, runs the job, commits `keccak256(plaintext result)` on-chain (unchanged), and delivers `seal(result, resultKey)`. It stores nothing but that ciphertext.
4. The buyer decrypts (the AEAD fails on any tampering), checks the plaintext against the on-chain `resultHash` (unchanged), releases, and sends an **ack**; the provider drops its stored ciphertext.

The buyer's result key is derived from its wallet: `HKDF(sha256(signature over "cod/result-key/v1 | chain | escrow | job"))`. EIP-191 signing is deterministic (RFC 6979), so a buyer that restarts mid-job re-derives the key and can still fetch the result. Nothing is stored, and without the wallet nobody can derive it.

**On-chain data is unchanged:** `specHash` is still the keccak of the normalized plaintext `{tool, args}`, and `resultHash` the keccak of the plaintext result. Contracts did not change and verifiers re-run exactly as before. Consequence: those hashes are public, so a *low-entropy* prompt can be confirmed by someone who guesses it. High-entropy inputs (long text, random seed, files) are not exposed by a hash.

### Compatibility decision: refuse, with an explicit opt-out

* Buyers default to `require_encryption: true` (`Buyer({ requireEncryption })`, env `COD_REQUIRE_ENCRYPTION=0` flips the default, MCP `run_job` / `run_batch` argument `require_encryption`). A provider whose accept or quote has no `jobKey` (an older version) is **not hired**, and nothing is sent to it. The bid then reports it under `dropped` ("provider offers no encrypted jobs ...").
* `require_encryption: false` explicitly allows the old plaintext protocol for providers that cannot encrypt (providers that *can* are always used with encryption). The legacy request is the same as before.
* Providers accept legacy plaintext runs by default so existing buyers keep working. Their results are held **in memory only** (no disk, because there is no buyer key to encrypt to). `COD_REFUSE_PLAINTEXT=1` (`refusePlaintext`) makes a provider refuse every plaintext quote / reserve / run.
* A downgrade cannot be forced by a third party: the job key is inside the provider's wallet-signed accept, and a missing key makes a default buyer walk away.

## 2. No plaintext at rest (provider)

* `provider-jobs/<id>.json` holds **only** `{ v:2, sealed: <result encrypted to the buyer>, meta: <job id, result hash, commit tx, signed receipt: all public/on-chain> }`. No tool, no args, no prompt, no plaintext result.
* `private: true` (MCP `private`, `runJob({ private: true })`): the result is kept **in memory only**; the file is a content-free stub (`meta` only) so the job still finalizes after a restart. `persistResults:false` does the same for every job.
* Cleanup: the buyer's **ack** after a verified release drops the ciphertext (memory and disk) immediately; otherwise a **TTL** (`COD_RESULT_TTL_SEC`, default 3600 s) sweeps it. The stub stays until the job is final, then `settle()` removes it. Files older than 8 days are removed at start-up.
* Plaintext `tool`, `args` and `result` stay in the process's **memory** while the job is open, because a dispute verifier may ask for them (`reveal`) and an appeal needs them as evidence.
* **Encrypted at rest (2026-12-12, contract batch):** the same three fields are also written to `provider-jobs/<id>.json` as `enc` (AES-256-GCM, key = keccak256 of this wallet's signature over a fixed message, so only this wallet can open it; no prompt or result appears in clear on disk). Reason: a provider that restarts (update, reboot) and then receives a wrong verdict must still be able to appeal (live testnet: job #20 could not be appealed after a restart). The file is deleted when the job is final (finalized, resolved, and no open appeal of ours), and files older than 8 days are removed at start-up. `private: true` jobs and `persistResults:false` stay memory-only: such a provider cannot appeal after a restart. After a restart `settle()` restores an appeal we had opened (`resumeAppeal`) and `reveal` serves the assigned verifier from the decrypted state.
* Start-up **scrubs** files left by older versions (args / prompt / result removed).
* No prompt, args or result is logged by the node or the worker (logs carry job id, tool, model, hashes). The tests grep logs, the wire and the whole provider home for a canary.

## 3. Model backends

* `worker/lib/privacy.cjs` `llamaServerArgs()` / `cod-worker launch-llama` start **llama-server** with `--log-disable --no-slots --no-cache-prompt --cache-ram 0 --no-webui`, no `--slot-save-path`, no `--log-file`, stdout/stderr discarded, loopback only by default, API key in `LLAMA_API_KEY` (not on the command line, where `ps` shows it). Flags that would undo this are refused. Verified against a real `llama-server` (b12932): it serves, logs nothing, `/slots` is off, and a canary prompt is on no disk (`COD_TEST_LLAMA_BIN` / `COD_TEST_GGUF` run the live test).
* **LM Studio and ComfyUI keep their own history** (LM Studio: conversation and server logs; ComfyUI: `/history` and outputs with embedded prompt metadata). The worker prints a warning at start-up when it finds either (`privacy warning: ...`). **It never changes their settings** (LM Studio's port 1235 setup is untouched).

## 4. Isolation

* Anything the worker launches (the docker CLI for hosting, the model server launcher) gets a **minimal environment**: an allowlist (`PATH`, `HOME`, locale, temp dirs, the few Windows system variables, `DOCKER_*` for docker, GPU selection for a model server). Everything else (wallet and owner passphrases, RPC and LM Studio API keys, cloud credentials, proxy credentials) is **not passed**. Tests start a real child with canary secrets in the parent environment.
* **`confidential_only`** (buyer option; MCP `confidential_only`): hire only providers that report a TEE attestation which a configured verifier accepts. **This is a stub.** No provider can produce attestation without confidential-compute hardware (AMD SEV-SNP, Intel TDX, NVIDIA H100/Blackwell CC) and this repo bundles no vendor verifier. Today the offer's `attestation` field is `null` unless a provider supplies evidence (`attestation` option or `COD_TEE_ATTESTATION_FILE` = `{ type, report, reportData }`), and `Buyer({ attestationVerifier })` is `null`, so a `confidential_only` job stays *unfilled* with the reason. A real verifier receives `{ attestation, jobKey, peerId, wallet }` and must check the vendor signature chain, the expected measurement, and that `reportData == sha256(jobKey)` so the evidence is bound to the key the buyer encrypts to.

## 5. Options

| where | option | default |
|---|---|---|
| buyer | `require_encryption` / `COD_REQUIRE_ENCRYPTION` | true |
| buyer | `private` | false |
| buyer | `confidential_only` | false (stub) |
| provider | `encrypt` (publish job keys) | true |
| provider | `refusePlaintext` / `COD_REFUSE_PLAINTEXT=1` | false |
| provider | `persistResults` | true (sealed only) |
| provider | `resultTtlSec` / `COD_RESULT_TTL_SEC` | 3600 |
| provider | `attestation` / `COD_TEE_ATTESTATION_FILE` | none |

## 6. What a provider sees

| | with this change (stock software) |
|---|---|
| prompt / args | in the node process memory and the backend's memory while the job runs (**unavoidable without a TEE**) |
| result | same, until it is encrypted for the buyer; the backend still produced it |
| on disk | ciphertext only, deleted at ack / TTL; nothing for `private` jobs |
| logs | metadata only |
| the public bid, accept and fill | tool, model, `max_tokens`, `input_chars`, price, wallets, addresses: **never** the prompt |
| on-chain | parties, amount, `specHash`, `resultHash`, timing |

## 7. Residual risks (read these)

1. **No TEE: the hardware owner can read RAM.** Prompts and results exist in plaintext in the node and model server memory and in GPU memory. The owner (or malware, a hypervisor, a cold-boot or DMA attack) can read them. `confidential_only` is a stub until confidential-compute hardware and a verifier exist.
2. **Swap, hibernation and crash dumps.** Plaintext pages can be swapped out, written to a hibernation file or into a core / crash dump. Mitigations are the provider's: encrypted swap, no hibernation, `ulimit -c 0` / disable crash dumps, a dedicated OS user.
3. **A modified backend or node.** Everything above describes the stock software. A provider can run a patched worker or `llama-server` that logs prompts; encryption ends at the process that has to compute. Picking providers with a deposit and good reputation reduces, but does not remove, this.
4. **Metadata.** Who, when, which tool and model, the public price parameters, sizes (ciphertext length tracks plaintext length; no padding), timing, and the on-chain hashes. The `specHash` / `resultHash` are keccak of plaintext, so a low-entropy input can be confirmed by a guess.
5. **Disputes disclose content.** If you challenge a job, the assigned verifier (another provider) receives the plaintext args and result so it can re-run. Use `disputable: false` for very sensitive jobs, at the cost of having no dispute protection.
6. **Hosting sessions** (`host_exec`) are not end-to-end encrypted: commands, stdin and output are visible to the machine that runs the container.
7. **`private` and `ack` are honored by honest providers.** A provider that wants to keep a result can. The cryptographic guarantee is only that the stock software does not.
8. **Backends with their own history** (LM Studio, ComfyUI, Ollama, vLLM) can store prompts regardless of this node. The worker warns; it does not change them.
9. **Legacy opt-out.** `require_encryption: false` sends plaintext over the (Noise-encrypted) libp2p link to providers that cannot encrypt.
10. **Buyer side.** `COD_NODE_HOME/results` and `batches` hold your own prompts and results in plaintext on your machine; protect that disk. A leak of the buyer wallet key lets someone re-derive result keys (the provider's stored ciphertext lives only until ack / TTL).
11. **Public job keys.** A job key appears in the signed accept (and in a published fill). It is a public key and can only be used to encrypt to the provider; running a job still needs the buyer's signed `run_auth`.
12. **Memory hygiene.** JavaScript cannot reliably zero strings and buffers; the job key's private half is dropped (garbage collected) when the job starts or the key expires, not wiped.

## 8. Tests

`node/test/privacy.test.js` (anvil + libp2p + a mock LLM that echoes the prompt): round trip, tamper rejection (every field, wrong key, wrong context, a modified `run` is refused before anything runs), the canary is absent from the wire, gossip, logs and the whole provider home, `private` flag, restart (ciphertext only), ack and TTL purge, legacy refusal and opt-out, sealed quote on the direct path, `refusePlaintext`, `confidential_only`, scrub of old files. `test/privacy.test.cjs`: minimal environment (including a real child process), llama-server flags, backend warnings, and an optional live llama-server check.
