# Lane G live run on Base Sepolia (2026-12-12): results and transactions

Short testnet constants, test value only, no mainnet, no keys. Driver: node/scripts/gov-sim/lifecycle.mjs (MODE=live, resumable). State: /workspace/cod-testnet/gov-live/state.json.

## Governed set (deployed 2026-12-12 about 14:18 CST)

| Contract | Address |
|---|---|
| governor | 0x0B9239b35Ae096a48Ca04F6b2E7D3630C0cffFcC |
| timelock | 0xFdC560aBb42007B32336f15F958D877f36F351E2 |
| params | 0xb19695c1351A3a043acA98eaEBC47fbE2bCA53fd |
| releases | 0xbFaDF81122B6a79a2AD66FE85Bf268F281dED871 |
| book | 0x42Ae39844af8d20Ad3a6dEdD27c48028e2EcB8A0 |
| snapshot | 0x65FB252758156B5c479c4af2448DF491EcA456C1 |
| escrow | 0xD1C4D0D17cF2Bdf084845DdCB9e785879eb97dE9 |
| registry | 0xc0F6f3096ae4e253A132A19D5790bC0a280Fe102 |
| reputation | 0xe9E30C79A8F7C66c263B64b0C4DC6f0419e25918 |
| appeals | 0xc664ff4380600cE2359037Cf2D4f97d9cc97b975 |

## Phases

| Phase | Result | Transactions |
|---|---|---|
| LC-1 settings deny (tipBps 200->250, 8 no) | Defeated, tipBps stayed 200 (first run ok:true) | propose [0xa8bf78fb](https://sepolia.basescan.org/tx/0xa8bf78fb3971b00ee5ba865f985f3c64090c1c4521a90ee97d8662de083226a2) |
| LC-2 settings approve (tipBps 200->240) | Executed, tipBps 240 ok | propose [0x3be7f193](https://sepolia.basescan.org/tx/0x3be7f193aa4c2e3477c317420273fd37a12ea0e9ac86903a89c989340039563c), queue [0x90a96753](https://sepolia.basescan.org/tx/0x90a96753fd42b76dfa766e1a389454ca63d6f0896915b3771747fdbde2a0544e), execute [0x499ace6c](https://sepolia.basescan.org/tx/0x499ace6c92ad507dcb7613618a3baca7a39e9913daeb2bcc4e85e6f91d0343a6) |
| LC-1b release deny | Defeated, nothing adoptable (first run ok:true) | propose [0x3b1412b4](https://sepolia.basescan.org/tx/0x3b1412b4687116bab07bfde16b69e5860b4035b68e28154f96889077402fb6f0) |
| LC-3 release approve (V2 set + node release) | Executed; V2 set deployed via deployEndorsed, nodes adopted, V2 job ok | propose [0xed863f83](https://sepolia.basescan.org/tx/0xed863f8306cf55b0c47e77cee1a63390b072180cc66894c20189a29c5d55da3f), queue [0x5515ddd9](https://sepolia.basescan.org/tx/0x5515ddd9abb76a9fefb672e5bf6f0a1e9760fdab8cfa63c736bf408b5cf334cc), execute [0xb2d08b49](https://sepolia.basescan.org/tx/0xb2d08b49db8ab9ba06d9d00f964a927384241738fcfaa9a26fe178605baaaac8) (first execute went Failed: under-estimated gas inside try/catch, re-queued and executed with 4M gas) |
| Live 2-of-3 appeal | ok (job 1, round state 2, job status 6) | appeal [0xacb01c3b](https://sepolia.basescan.org/tx/0xacb01c3b0244947a1e8ab7812e86e3087bc0c5cfebee9b244635089b78a01b0a) |
| Live arbiter overturn | ok (job 2, provider gain 0.07 on the first run) | arbitrate [0xc6ac3676](https://sepolia.basescan.org/tx/0xc6ac36768e18efb7841937cd555810917d00c5cec56a3fc20297ae684a5cfc8e) |
| Live C-05 stale-draw expiry | ok on the first run (seed block 70960734 -> 70961007, reseeded, never paid); the later ok:false is a resume re-evaluation artifact | stale assign [0xad21d67f](https://sepolia.basescan.org/tx/0xad21d67f9d40b791fad7f05e151ca6503e09d68a548e3aaa4ac909d38c789061) |
| Live RT probes (8) | all true |  |
| Pilot vote (raise constants to pilot values) | Executed; times() == PILOT_TIMES, verifierMinAge 86400 | propose [0x2e904818](https://sepolia.basescan.org/tx/0x2e904818bfd79ad6c9defcbffe17bbb0c58f0c6a334dc153cd949a3291506b01), queue 0x63e7c1c7..., execute 0x7f37187e... (see below) |

Pilot vote txs: queue https://sepolia.basescan.org/tx/0x63e7c1c785ce86ede0e53922a0c904461fafbcf2c70e4f859e493c2a4db863f7 , execute https://sepolia.basescan.org/tx/0x7f37187edd94b91a21f83f5588a440ec36ce7d3f75ceef7eb1f7b0304de0bccf (executed 17:25 CST with an explicit 4M gas limit).

## Final on-chain parameters (read 2026-12-12 17:3x CST)

- Governor times(0..17) = [2592000, 604800, 172800, 432000, 604800, 259200, 432000, 604800, 432000, 86400, 172800, 604800, 1209600, 2592000, 1209600, 259200, 86400, 604800] seconds = PILOT_TIMES (proposer age 30 d, stake age 7 d, review S/R/G 2/5/7 d, vote S/R/G/F 3/5/7/5 d, timelock T0-T3 1/2/7/14 d, flag 30 d, grace 14 d, cooldown 3 d, swing 1 d, raise interval 7 d).
- Core registry verifierMinAge = 86400; escrow tipBps = 240.

## Known artifacts in state.json

A resumed driver re-evaluated finished phases against later chain state, flipping ok to false for LC-1 (tipBps is 240 after LC-2), LC-1b (a V2 release became adoptable after LC-3), the arbiter provider gain, and C-05 (the job had completed). The first passing results are kept under "(first run)" keys and the driver now keeps the first passing result.
