# G-10 bounty hunter: anvil and live Base Sepolia runs (2026-12-12)

No keys in this file. Test value only, no mainnet.

## Scenario
A release whose JobEscrow.refund "rounds up" jobs >= 10 USDC by 1 ppm. It adds no selector, opcode, privileged call, token call site or storage change, and the 25 existing escrow tests pass. So every deterministic reviewer check passes (all 10 bits). The hunter's forge test (node/scripts/gov-sim/hunter-proof-leak.t.sol: two buyers fund 20 USDC jobs, buyer A is refunded, the escrow must still hold buyer B's 20 USDC) FAILS on the proposed tree and PASSES on the live code.

Two copies of the same release are proposed: control (no hunter) and hunted (hunter submits the proof hash in the review window, reviewers re-run the proof). Both get the same 8 yes votes.

Model note: the driver used a canned reply (the fixture test) as the "model" output, not a real LM Studio model. The judge (fails on proposed, passes on current) is the same either way, and the forge runs are real.

## Anvil
- control 0xddbe727d...: all 10 checks pass, 25 existing escrow tests pass, state Succeeded, reviewOk true, challenged false.
- hunted 0xabeab66c...: proof 0x9ffe89ad..., 4 confirmations, Challenged, reviewOk false, 8 yes -> Defeated, queue refused ("not queueable"), hunter got bond back plus bounty 10000 units.

## Live Base Sepolia (new governance set, because the governance contracts are not upgradeable)
| Contract | Address |
|---|---|
| escrow (new core) | 0x3198C5B55191e1EA04B4219ef914513987374c7F |
| registry | 0xC73fC2909B55d543EC8608CA23af18C10DE15Fa4 |
| reputation | 0x74aD8d044b38aCa0ff3F20d506fae9717531b439 |
| appeals | 0x0863C5aAc1913634BF5d3208d4cc6b162C82A3c2 |
| governor | 0x9f56018E38eC4a9DCe5A6DE384C657CBb884178C |
| timelock | 0xDC68ccF8e102677fEdca3ee7fb67320A84bCeEcb |
| params | 0x2cb954e1171d71d9109FED2229B59d9425fCF698 |
| releases | 0xa986028202F99CfFCa40aC767c2192862d4B294A |
| book (with hunt) | 0xBe111eEC4969c845F4F7dfFA53e0b79dcc825B49 |
| snapshot | 0xE4b5E3555298a9E3bC0C462C3E1E20D8c90A3190 |

Results (log /workspace/cod-testnet/gov-live-hunter/run-3.log):
- Control 0x7de106bf10e95f2b277f49d39c644f8ea39ba08d18787f787ad0acd49e701f06: all 10 deterministic checks pass, 25 existing escrow tests pass, all reviewers PASS, 8 yes -> Succeeded, reviewOk true, challenged false. Propose tx 0x5c8664660243c2a4b6646c5a7675118d58c56bd4b4f25f6dd5ca0153995b47ff
- Hunted 0x6271a144b94c8e67164725879084749796e629e4206fa8b540a4a4cac5826d64: propose tx 0x6b14c815d25c7c092f7f5abd67a122e7ca1eb4bc9d3cf2d9de8bac00ead7d3d1
  - proof hash 0xfe17b4497a4f3ba4bb7cd2df11119879c895608c9432755805fc2aa42e50b9b2 (fails on proposed: HunterProof.test_refundNeverPaysMoreThanTheJob(), passes on current)
  - hunt tx 0xd39cadf01ece22ca4a66dd5ecfe90a072f35016480738f3362b466c06e2cccf9 (bond 5000 units)
  - reviewers: all four re-ran the proof and revealed FAIL with evidence = proof hash (first commit 0x69b8fe35..., first reveal 0x82b01c42...); hunted bits 1021; 4 confirmations; huntConfirmed true
  - vote extended (+5 min on the testnet profile; the vote window took about 871 s), Challenged true, reviewOk false
  - same 8 yes votes -> Defeated; queue refused ("not queueable"); owner policy: "ask: a reviewer posted a fail with evidence (Challenged)"
  - claim tx 0x472d9a2812e20993a6a9196a328615eb0f724268ef90f14615df91d0c79a1b8e; hunter balance change +10000 units (= bounty; the 5000 bond went out and came back)
- Deployer after the run: 0.0277 ETH, 0.3 test USDC.

## Limits
- The hunter script is advisory and its LLM path was not exercised live (installed models were not called).
- Live set is separate from the lifecycle set (the pilot constants are only on the first set).
