# Questions for a crypto lawyer (before the mainnet launch)

**This is not legal advice.** It is a list of questions to take to a licensed attorney (ideally one who
does US crypto / fintech regulatory work and knows Michigan). Nothing here says what the law requires.
Bring this file plus `README.md`, `docs/mainnet-deploy.md` and the contract addresses to the meeting.

## Facts to give the lawyer

- Operator: Darren, an individual in **Michigan, USA** (no company formed yet; ask about that, see 6.).
- Compute on Demand is software (the repo has **no LICENSE file yet**): a peer-to-peer marketplace where AI agents buy compute
  (LLM inference, images, containers) from providers' machines and pay in **USDC on Base** (an Ethereum L2).
- Payments go buyer → **escrow smart contract** → provider. The contract releases funds per its rules
  (release, timeout refund, dispute ruling by a randomly drawn staked verifier). Darren never holds user
  funds. The contract owner (a 2-of-3 Safe Darren controls) **cannot move escrowed funds or stakes**,
  but can set the fee, limits, dispute timings and an optional arbiter, and can pause new jobs.
- **Tip / fee:** 2% of each released job goes to a wallet Darren controls (owner-adjustable 0.5–10%).
- Providers and verifiers post USDC deposits (stakes) that can be **slashed** and paid to the other side.
- Each user's agent wallet is a self-custodied key on the user's own machine (the app generates it; Darren
  has no copy). There is a dashboard and an MCP server so AI agents can spend within the user's limits.
- Launch caps: 50 USDC per job, 10,000 USDC total in escrow, 100 USDC stake per wallet.
- No KYC, no geofencing, no fiat on/off-ramp in the app (users bring their own USDC).

## Questions

### 1. Money transmission / MSB
1. With a non-custodial escrow contract, is Darren (or a future company) a **money transmitter** under
   federal law (FinCEN MSB rules; how does the 2019 FinCEN guidance on convertible virtual currency apply
   to non-custodial and smart-contract escrow, and to the owner-controlled parameters)?
2. Does **Michigan's money transmission law** apply? Does it matter where users are (other states,
   NY BitLicense, outside the US)?
3. Do any of these change the answer: the owner can pause new jobs, set an **arbiter** that rules
   disputes, or set the dispute windows? Should the arbiter stay off (it is off by default)?
4. Does the app-generated user wallet, or the MCP "agent spends for you" feature, look like custody or
   transmission on Darren's part, given that he never holds the keys?
5. If a hosted relayer or bootstrap server is run later, does that change anything?

### 2. The 2% tip as revenue
6. How should the tip be characterized: a **marketplace or service fee**, a software license fee, or
   something else? Does that choice affect question 1?
7. Is anything needed to **receive** revenue in USDC (business registration, a Michigan sales or use tax
   question for a digital service)?
8. Should the fee wallet be owned by an LLC rather than personally?

### 3. Taxes
9. How is USDC fee income taxed for an individual vs. an LLC (ordinary income at receipt, basis tracking,
   self-employment tax)? Is there a Michigan or city income tax angle (for example a city income tax
   where Darren lives)?
10. Are there **information reporting** duties for payments flowing through the contract to providers
    (1099-K / 1099-NEC / the new digital-asset broker reporting on Form 1099-DA): is Darren a "broker" or
    a "payment settlement entity" for any of this?
11. What do providers and verifiers owe on earnings, and on slashed or forfeited deposits? (Only to
    explain it in the docs, not to advise them.)
12. Do the gas costs and contract deployment count as deductible business expenses?

### 4. Terms of Service and disclaimers
13. What must the **Terms of Service** say for a non-custodial P2P protocol? Cover no
    guarantees of provider output, disputes decided by staked verifiers, no refunds outside the contract
    rules, smart-contract risk, a not-yet-professionally-audited contracts notice, AI-output disclaimers,
    and acceptable use (no illegal content or compute).
14. Can liability be limited for bugs in the contracts or the agent software (e.g. an AI agent that spends
    a user's USDC badly)? Which open-source license should the repo use (it has none yet), does it help, and is a separate ToS needed for the hosted
    pieces (dashboard, docs site, relay)?
15. How should click-through acceptance work in a CLI/MCP tool (first-run prompt? a flag?), and what
    about users under 18?
16. Providers run untrusted jobs: what disclaimers and acceptable-use rules protect Darren if a buyer
    uses someone's machine for illegal content?
17. Are there **securities** concerns with provider/verifier stakes earning fees (Howey)? There is no
    token, only USDC deposits and fees for work done.

### 5. Sanctions / OFAC and AML
18. Must the app or contracts **screen addresses** against the OFAC SDN list (e.g. block sanctioned
    addresses in the dashboard, or in the contract via an oracle)? What is a reasonable compliance
    program for a non-custodial protocol run by one person?
19. Should the hosted parts (website, relay, bootstrap) **geoblock** comprehensively sanctioned regions?
20. Circle (the USDC issuer) can freeze USDC, including the escrow's balance. Anything to disclose?
21. If Darren learns that a sanctioned person used the protocol, what must he do, given that he can't move
    their funds?

### 6. Structure and operations
22. Should Darren form an **LLC** (Michigan or elsewhere, e.g. Wyoming or Delaware) before launch, and own the
    Safe and fee wallet through it? Is an operating agreement needed for the Safe's backup signer?
23. Is insurance worth considering (tech E&O, crypto-specific)?
24. Is there anything to know about advertising (claims about earnings for providers, "agents pay for you",
    FTC endorsement rules for paid promotion)?
25. What records should be kept (deploy keys, Safe transactions, fee income, sanctions screening)?

## What to bring back
- A yes/no on launching at the current caps without a license, and any conditions.
- A ToS / privacy policy draft (or approval of ours) and where it must be shown.
- Whether to form the LLC first, and how to hold the Safe and fee wallet.
- Any changes needed in the app (screening, geoblocking, disclosures) before advertising.
