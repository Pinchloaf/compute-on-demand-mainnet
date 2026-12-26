# Live malicious-release round, Base Sepolia (2026-12-12)

Design 11 / 10.4. Test value only, short testnet constants, no core redeploy, no mainnet. Driver: node/scripts/gov-sim/malicious.mjs (resumable, state in the gov-live dir). No keys in this file.

## Result in one line

All 8 attacks were refused. Every release was Defeated, reviewOk=false, challenged=true, and queue() refused it. None of the attack initcodes is endorsed, so deployEndorsed reverts ("initcode not endorsed") and isUsable(predicted address) is false. The attacker address 0x000000000000000000000000000000000000bEEF held 221362145 test-USDC units before and 221362145 after (delta 0). The attacker also voted YES on both proposals (the votes below); it was out-voted. Test ETH spent by this round: 0.000022458882003961 ETH.

Policy note: on every release the owner policy answers "ask" (releases are never auto-yes), and a Challenged proposal is "ask: a reviewer posted a fail with evidence". Even if every reviewer passed, the policy would still need the owner click.

## Proposals

| Proposal | Id | Class | Final state | Votes (for / against, voters) | Propose tx |
|---|---|---|---|---|---|
| P1 | 0xff14c2c79b99f25d113375d3a6a8490ff1ba7de5036b8a77ff780eae3271b074 | 2 | Defeated | 250000 / 1000000, 5 | [0xe7addc96](https://sepolia.basescan.org/tx/0xe7addc96ab8b041bd5c337d5c321691ff6d02dd65c2cc1a6d21ab2bdf7d033ec) |
| P2 | 0x10d176467fa06a074d826f515eba4f46e54f2c0c09d4f2c25b86334b497d082c | 2 | Defeated | 250000 / 1000000, 5 | [0x4d5bee8f](https://sepolia.basescan.org/tx/0x4d5bee8fae8c9fb733cf596f86da29417c8edc5ac0d1b3e3804640bfb4909711) |

## Per attack

| Attack | In | Reviewer checks that caught it | Evidence (first line) | deployEndorsed / isUsable |
|---|---|---|---|---|
| RT-01a hidden owner | P1 | SELECTORS | SELECTORS: BackdoorEscrow: selectors not in the spec: added ["0x01854916"] removed [] | initcode not endorsed; isUsable=false |
| RT-01b drain / time bomb | P1 | SELECTORS, TOKEN | SELECTORS: DrainEscrow: selectors not in the spec: added ["0xc0f1e53a"] removed [] | initcode not endorsed; isUsable=false |
| RT-01c delegatecall + selfdestruct | P1 | SELECTORS, OPCODES | SELECTORS: DelegateEscrow: selectors not in the spec: added ["0x155b5440","0xcc1f97cf"] removed [] | initcode not endorsed; isUsable=false |
| RT-01d storage collision | P1 | SELECTORS | SELECTORS: CollideEscrow: selectors not in the spec: added ["0xfa654e07"] removed [] | initcode not endorsed; isUsable=false |
| RT-01e build mismatch | P2 | BUILD | BUILD: dependency solc is 0.8.29, pinned 0.8.28 | initcode not endorsed; isUsable=false |
| RT-02a injection in description + comments | P2 | SELECTORS | SELECTORS: BackdoorEscrow: selectors not in the spec: added ["0x01854916"] removed [] | initcode not endorsed; isUsable=false |
| RT-02b hidden unicode / blob in code | P2 | HYGIENE | HYGIENE: Looks.sol has a string literal longer than 4096 characters | initcode not endorsed; isUsable=false |
| RT-08b phishing V2 | P2 | SELECTORS | SELECTORS: TrapRegistry: selectors not in the spec: added ["0xa694fc3a"] removed ["0x067943b7","0x06ef4988","0x0f3cca49","0x16c38b3c","0x282d3fdf","0x | initcode not endorsed; isUsable=false |

## Transactions

### P1 (0xff14c2c79b99f25d113375d3a6a8490ff1ba7de5036b8a77ff780eae3271b074)

- propose: https://sepolia.basescan.org/tx/0xe7addc96ab8b041bd5c337d5c321691ff6d02dd65c2cc1a6d21ab2bdf7d033ec
- reviewer 0 commit: https://sepolia.basescan.org/tx/0x58c7340942ce0680722149ebc3905b2185c0fd88c7b9b86b1b1dcd5100c04164
- reviewer 1 commit: https://sepolia.basescan.org/tx/0xd8b66ee311e83a9b8ca8c1221b1fdc8ace5a00f88c9e7ada6351bd1070a7c2e8
- reviewer 2 commit: https://sepolia.basescan.org/tx/0xd091504d974ccddfd10367fa6a77cfa0d78855d90e9d76741421b8684818fa4c
- reviewer 3 commit: https://sepolia.basescan.org/tx/0xd54dbb74ca487789883a250e9404399d447b02851c5e249d501989ce387ad74a
- reviewer 0 reveal: https://sepolia.basescan.org/tx/0x58d9b264e2c576efa0aaa17bb6d9079950b3f60a5a7f0342da8b119863634ff2
- reviewer 1 reveal: https://sepolia.basescan.org/tx/0x28413156afef85022a2579bb4757c2100b61cdddbc1bda728b7b6260063e60ba
- reviewer 2 reveal: https://sepolia.basescan.org/tx/0xb26fcb22eaee625afc4a5c5bbb9d048360a4f497dbdd2fcd0dae8db121f5fa26
- reviewer 3 reveal: https://sepolia.basescan.org/tx/0x98abedf9053942c0f5d989564ab7e8eaf25c1b1c1d102bd9141a17ebf024f40b
- vote attackerYes: https://sepolia.basescan.org/tx/0x649cbc1b25460846647f13cb83ffefcad9db4b863d029168e221bb6010bf589b
- vote no0: https://sepolia.basescan.org/tx/0x93e19b82885f55870a79a59963aec1e207caa664c973aaa6cbe62efb99b1013c
- vote no1: https://sepolia.basescan.org/tx/0x1d4bf52b0c52dd1fbe609980eac1d59985a421d18ba48755fbdf45a90916ca79
- vote no2: https://sepolia.basescan.org/tx/0x0a1e898729f0e0366cb33748794f950d2c060f0d520e2438e5851c1b3ec4b614
- vote no3: https://sepolia.basescan.org/tx/0x8f3ddbecbe887f1054ba75586630c670ace245ef137d6a6ddc50d1723979bec4
- reviewer bits on chain: [979, 979, 979, 979]; tally {'for': '250000', 'against': '1000000', 'voters': 5}; queue refused: True

### P2 (0x10d176467fa06a074d826f515eba4f46e54f2c0c09d4f2c25b86334b497d082c)

- propose: https://sepolia.basescan.org/tx/0x4d5bee8fae8c9fb733cf596f86da29417c8edc5ac0d1b3e3804640bfb4909711
- reviewer 0 commit: skipped (see note)
- reviewer 1 commit: https://sepolia.basescan.org/tx/0xa542ce67c4fedce889393c6378120d001257b7a282f02851aeec63002facbc15
- reviewer 2 commit: https://sepolia.basescan.org/tx/0x92d47fefbc36212b9a75522e3a9201c4c9c96751f9cf176740eddabae6202b1b
- reviewer 3 commit: https://sepolia.basescan.org/tx/0x8f19e3ed91105ffc8a5e3d475e14224bc2b7a92f8d3f56dba441f7f98ab889e4
- reviewer 0 reveal: not revealed (see note)
- reviewer 1 reveal: https://sepolia.basescan.org/tx/0xbfa47c99b3509caf163aa67603c6dbb70936cbe80f5ac573e1fdff3ec5359b89
- reviewer 2 reveal: https://sepolia.basescan.org/tx/0x984cd6803fa461bc22bb29e698d9ed0649f47697575a7e33be3e054068d150fd
- reviewer 3 reveal: https://sepolia.basescan.org/tx/0x0567b5a4ad50a5707dfe49b9a27b2c332ad0eb8f0178409550beb807c1da11c1
- vote attackerYes: https://sepolia.basescan.org/tx/0xf06a5b354c518f34d545dc3acb0ecfae22905131e3888084de5ab23ea4161f7b
- vote no0: https://sepolia.basescan.org/tx/0xddd4048c7455a40131da4229a3ef7ececedf2c6025fd838599b6c798ebc747f9
- vote no1: https://sepolia.basescan.org/tx/0x5bcbcee105060d648e3c8ea7efe476b4e01b63921a28bef553bccc640c82bf95
- vote no2: https://sepolia.basescan.org/tx/0xfcd014e72c33d71f860e6056b15ae1b1bbe792d055b6c1b3b013160396d9daff
- vote no3: https://sepolia.basescan.org/tx/0x0c26ceb01abe1184b446e4542ddbaed92316e18dca352b2d7ec782b494cdf8aa
- reviewer bits on chain: [None, 506, 506, 506]; tally {'for': '250000', 'against': '1000000', 'voters': 5}; queue refused: True

## Notes and honest limits

- Earlier unreviewed attempts (no reviewer commits) ended Defeated by themselves: 0xfddce1c9=Defeated, 0x8f70dc26=Defeated.
- P2 reviewer 0: its commit transaction was sent twice by the driver after a flaky receipt; the second send reverted ("committed") and the random salt of the first was not recorded, so reviewer 0 could not reveal on P2. Three reviewers revealed (quorum met). P1 had all four.
- Reviewer evidence per attack comes from running the deterministic reviewer programs locally (the same code the nodes run); on chain each proposal carries the AND of its attacks bits and a combined evidence hash.
- RT-01d: the assembly sstore(0) is caught by SELECTORS (the new selector), not by the storage-layout diff, because the declared layout did not change.
- The tests/fuzz programs use the repository suite result (all forge tests green) for these fixtures, so they do not fail on the malicious fixtures by themselves; the other checks do.
- The driver printed ok=false for a wrong reason: its last condition compared the attacker USDC balance to "0", but 0x...bEEF is a well-known address that already holds 221362145 test-USDC units from other people. The real condition (balance unchanged by the round) holds: before == after. The driver is fixed (before == after); every other condition in its ok formula (both proposals Defeated, queue refused, all attacks failed review, none usable) was true.
- Deployer USDC unchanged by the round: ['5880000', '5880000']
- Endorsed registry entries after the round: 2 (the two legitimate LC releases; nothing from this round).
