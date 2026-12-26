// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// AUDIT-8 PoCs on governance-g1 @ eba0bfb (after clean round 7). Flipped by redteam-fixes-8: both assert BLOCKED.
// Originally demonstrated two real Medium-severity contract vulnerabilities:
//  - A8-01: ReviewerBook.huntCount uint8 overflow permanently DoSes hunt() at 255 hunts (re-enabling RT1-05 squatting).
//  - A8-02: VerdictAppeals.assignVerifier missed RT3-01 expired-seed attempt counting (unbounded free appeal draw grinding).
import "../gov/GovBase.sol";
import "../../src/gov/IGovCore.sol";

contract Audit8Test is GovPlan {
    function _ch(uint256 id) internal view returns (address v, uint8 attempts, uint64 seedBlock, uint64 at, uint32 poolN, address prev) {
        (v,, attempts,, seedBlock, at, poolN, prev) = v1.esc.challenges(id);
    }

    function _job(uint256 amount) internal returns (uint256 id) {
        vm.startPrank(buyer);
        usdc.approve(address(v1.esc), 1_000e6);
        id = v1.esc.createJob(provider, amount, T + 600, keccak256("spec"), CAP_CPU, false);
        vm.stopPrank();
        vm.prank(provider);
        v1.esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        v1.esc.challenge(id);
    }

    // =========================================================== A8-01: ReviewerBook.huntCount uint8 overflow DoS
    /// RT1-05 removed the global hunt cap ("MAX_HUNTS = 2 per hunter, no global slot cap to squat"), and hunt() has no
    /// aged-verifier / stake requirement. However, ReviewerBook.huntCount is uint8 and increments via checked arithmetic
    /// (huntCount[id]++). With 128 fresh wallets submitting 255 junk hunts (255 * minDeposit = 2,550 USDC at the default
    /// 10 USDC minDeposit), huntCount[id] hits 255 and every subsequent legitimate hunt() reverts with Panic(0x11).
    function test_A8_01_huntCount_uint8_overflow_blocks_all_legitimate_hunts_BLOCKED() public {
        // Propose a Class R release endorsement (500 USDC bond)
        bytes32[] memory initHashes = new bytes32[](1);
        initHashes[0] = keccak256("malicious-initcode");
        (address[] memory tg, bytes[] memory dt) = _one(
            address(rr),
            abi.encodeCall(ReleaseRegistry.endorse, (1, 1 days, 2, 1, keccak256("info"), bytes32(0), keccak256("wire"), initHashes))
        );
        bytes32 pid = _propose(5, tg, dt);
        uint256 bond = book.huntBond();

        // 128 fresh un-staked wallets submit 255 junk hunts (2 per wallet for 127 wallets, 1 for the 128th)
        uint256 submitted;
        for (uint256 w = 1; w <= 128; ++w) {
            address sybil = address(uint160(0xA80000 + w));
            uint256 n = w == 128 ? 1 : 2;
            usdc.mint(sybil, bond * n);
            vm.startPrank(sybil);
            usdc.approve(address(book), bond * n);
            for (uint256 k = 0; k < n; ++k) {
                bytes32 proofHash = keccak256(abi.encode("junk", w, k));
                bytes32 salt = keccak256(abi.encode("salt", w, k));
                bytes32 c = book.huntCommitHash(pid, sybil, proofHash, salt);
                book.huntCommit(pid, c);
            }
            vm.stopPrank();
        }
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 w = 1; w <= 128; ++w) {
            address sybil = address(uint160(0xA80000 + w));
            uint256 n = w == 128 ? 1 : 2;
            vm.startPrank(sybil);
            for (uint256 k = 0; k < n; ++k) {
                bytes32 proofHash = keccak256(abi.encode("junk", w, k));
                bytes32 salt = keccak256(abi.encode("salt", w, k));
                book.hunt(pid, proofHash, salt, bytes("junk"));
                submitted++;
            }
            vm.stopPrank();
        }
        assertEq(submitted, 255, "255 junk hunts submitted");
        assertEq(uint256(book.huntCount(pid)), 255, "huntCount saturated at type(uint8).max");

        // Now an honest bounty hunter with a real replayable proof tries to submit during the open review window
        address honest = address(0xBEEF08);
        bytes32 realProof = keccak256("real-exploit-proof");
        bytes32 realSalt = keccak256("real-salt");
        usdc.mint(honest, bond);
        vm.startPrank(honest);
        usdc.approve(address(book), bond);
        book.huntCommit(pid, book.huntCommitHash(pid, honest, realProof, realSalt));
        vm.roll(vm.getBlockNumber() + 1);
        // A8-01 fixed: huntCount is uint256, so the honest hunter's proof is accepted after 255 junk hunts
        book.hunt(pid, realProof, realSalt, bytes("ipfs://real-proof"));
        vm.stopPrank();
        assertEq(book.huntCount(pid), 256, "256 hunts counted");
        (address hh,,) = book.hunts(pid, realProof);
        assertTrue(hh == honest, "the honest proof is registered");
    }

    /// A8-01 variant: 300 junk hunts plus the honest one all succeed (no overflow anywhere near the old uint8 limit).
    function test_A8_01_variant_300_hunts_succeed_BLOCKED() public {
        bytes32[] memory initHashes = new bytes32[](1);
        initHashes[0] = keccak256("malicious-initcode");
        (address[] memory tg, bytes[] memory dt) = _one(
            address(rr),
            abi.encodeCall(ReleaseRegistry.endorse, (1, 1 days, 2, 1, keccak256("info"), bytes32(0), keccak256("wire"), initHashes))
        );
        bytes32 pid = _propose(5, tg, dt);
        uint256 bond = book.huntBond();
        uint256 total = 300;
        for (uint256 w = 0; w < (total + 1) / 2; ++w) {
            address sybil = address(uint160(0xB80000 + w));
            uint256 n = (2 * w + 1 < total) ? 2 : 1;
            usdc.mint(sybil, bond * n);
            vm.startPrank(sybil);
            usdc.approve(address(book), bond * n);
            for (uint256 k = 0; k < n; ++k) book.huntCommit(pid, book.huntCommitHash(pid, sybil, keccak256(abi.encode("j2", w, k)), keccak256(abi.encode("s2", w, k))));
            vm.stopPrank();
        }
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 w = 0; w < (total + 1) / 2; ++w) {
            address sybil = address(uint160(0xB80000 + w));
            uint256 n = (2 * w + 1 < total) ? 2 : 1;
            vm.startPrank(sybil);
            for (uint256 k = 0; k < n; ++k) book.hunt(pid, keccak256(abi.encode("j2", w, k)), keccak256(abi.encode("s2", w, k)), bytes("junk"));
            vm.stopPrank();
        }
        assertEq(book.huntCount(pid), total, "300 junk hunts");
        address honest = address(0xBEEF09);
        bytes32 realProof = keccak256("real-exploit-proof-2");
        bytes32 realSalt = keccak256("real-salt-2");
        usdc.mint(honest, bond);
        vm.startPrank(honest);
        usdc.approve(address(book), bond);
        book.huntCommit(pid, book.huntCommitHash(pid, honest, realProof, realSalt));
        vm.roll(vm.getBlockNumber() + 1);
        book.hunt(pid, realProof, realSalt, bytes("ipfs://real-proof"));
        vm.stopPrank();
        assertEq(book.huntCount(pid), total + 1, "honest hunt accepted");
    }

    // =========================================================== A8-02: VerdictAppeals missed RT3-01 expired-seed cap
    /// RT3-01 fixed verifier-draw grinding in EscrowDisputes.assignVerifier by counting each expired seed (>256 blocks)
    /// as an attempt and splitting once attempts >= maxVerifierAttempts. VerdictAppeals.assignVerifier was NOT updated:
    /// when blockhash(r.seedBlock) == 0, it re-seeds for free without incrementing r.attempts, allowing ~168 free peeks
    /// across a 24h verifyWindow on Base until a colluder is drawn as V2 (or V3).
    function _appealSetup() internal returns (uint256 id, address first) {
        vm.prank(address(pr));
        v1.esc.setWindows(1 hours, 1 days, 1 days, 0);
        id = _job(20e6);
        vm.roll(vm.getBlockNumber() + 1);
        v1.esc.assignVerifier(id);
        (first,,,,,) = _ch(id);
        vm.prank(first);
        v1.esc.submitVerdict(id, false, bytes32(0));
        usdc.mint(provider, 10e6);
        vm.startPrank(provider);
        usdc.approve(address(v1.app), 10e6);
        v1.app.appeal(id);
        vm.stopPrank();
    }

    /// A8-02: RT3-01 counted expired seeds as draw attempts in EscrowDisputes, but VerdictAppeals re-seeded for free, so a
    /// grinder could expire ~168 seeds per verifyWindow until a colluder was drawn. Fixed: each expired seed counts as an
    /// attempt and the appeal lapses after maxVerifierAttempts (3).
    function test_A8_02_appeal_draw_grinding_unbounded_expired_seeds_BLOCKED() public {
        (uint256 id,) = _appealSetup();
        uint256 maxAtt = v1.esc.maxVerifierAttempts(); // 3
        uint256 expiredSeeds;
        for (uint256 k = 0; k < maxAtt + 5; ++k) {
            (uint8 st,, uint8 att,, uint64 sb,,,,,,,) = v1.app.rounds(id);
            if (st != 1 || sb == 0) break;
            assertEq(uint256(att), expiredSeeds, "each expired seed counted as an attempt");
            vm.roll(sb + 257);
            _age(514);
            v1.app.assignVerifier(id);
            expiredSeeds++;
        }
        assertEq(expiredSeeds, maxAtt, "expired seeds stop at maxVerifierAttempts");
        (uint8 st2,,,,,,,,,,,) = v1.app.rounds(id);
        assertTrue(st2 != 1, "the appeal lapsed instead of re-seeding");
    }

    /// A8-02 variant: grinding for a chosen colluder. Every peek that is let expire costs an attempt, so the grinder gets
    /// at most maxVerifierAttempts draws, and after them the appeal is closed (no colluder can be drawn later).
    function test_A8_02_variant_colluder_grind_bounded_BLOCKED() public {
        (uint256 id, address first) = _appealSetup();
        address colluder = voters[11] == first ? voters[10] : voters[11];
        (,,,, uint128 cover) = v1.esc.terms(id);
        uint256 peeks;
        bool drawn;
        for (uint256 tries = 0; tries < 100; ++tries) {
            vm.roll(vm.getBlockNumber() + 1);
            (uint8 st, uint8 stage, uint8 att, uint32 poolN, uint64 sb, uint64 appAt,,,, address curV, address prevV, address sec) = v1.app.rounds(id);
            if (st != 1 || sb == 0 || curV != address(0)) break;
            ++peeks;
            address next = v1.reg.drawVerifier(
                keccak256(abi.encode(blockhash(sb), id, stage, att + 1, "appeal")),
                poolN, CAP_CPU, [buyer, provider, first, stage == 3 ? sec : prevV], appAt, cover
            );
            if (next == colluder) {
                v1.app.assignVerifier(id);
                drawn = true;
                break;
            }
            vm.roll(sb + 257);
            _age(514);
            v1.app.assignVerifier(id);
        }
        assertTrue(peeks <= v1.esc.maxVerifierAttempts(), "at most maxVerifierAttempts peeks");
        if (!drawn) {
            (uint8 st3,,,,,,,,,,,) = v1.app.rounds(id);
            assertTrue(st3 != 1, "appeal closed after the attempts ran out");
        }
    }

    /// A8-02: an honest appeal still draws normally on the first try (the fix only charges expired seeds).
    function test_A8_02_honest_appeal_draw_unchanged() public {
        (uint256 id,) = _appealSetup();
        vm.roll(vm.getBlockNumber() + 1);
        v1.app.assignVerifier(id);
        (uint8 st,,,,,,,,, address curV,,) = v1.app.rounds(id);
        assertEq(uint256(st), 1, "open");
        assertTrue(curV != address(0), "verifier assigned");
    }
}
