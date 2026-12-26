// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// RED TEAM round 3 (redteam-1) -> REGRESSION (redteam-fixes-1): escrow / dispute. Attacks kept, asserted BLOCKED.
import "../gov/GovBase.sol";

contract RedTeam3Test is GovPlan {
    address attacker = address(0xBAD);
    event Tries(uint256 n);
    event Seed(bytes32 h, address next);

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

    // =========================================================== RT3-01 verifier-draw grinding by seed expiry
    /// The cheating provider peeks at each seed's draw and lets every non-colluder seed expire. Now each expired seed costs
    /// a draw attempt: after maxVerifierAttempts the job splits 50/50 instead of re-seeding, so the grind gets at most
    /// maxVerifierAttempts peeks (it used to be unlimited within the verify window).
    function test_RT3_01_draw_grinding_BLOCKED() public {
        vm.prank(address(pr));
        v1.esc.setWindows(1 hours, 1 days, 1 days, 0);
        uint256 id = _job(20e6);
        address colluder = voters[11];
        (,,,, uint128 cover) = v1.esc.terms(id);
        uint256 peeks;
        bool drawn;
        for (uint256 tries; tries < 100; ++tries) {
            vm.roll(vm.getBlockNumber() + 1);
            (address cur, uint8 att, uint64 sb, uint64 at, uint32 n, address prev) = _ch(id);
            if (sb == 0 || cur != address(0)) break; // no draw pending any more (split) or someone drawn
            ++peeks;
            address next = v1.reg.drawVerifier(keccak256(abi.encode(blockhash(sb), id, att + 1)), n, CAP_CPU, [buyer, provider, prev, address(0)], at, cover);
            emit Seed(blockhash(sb), next);
            if (next == colluder) {
                v1.esc.assignVerifier(id);
                drawn = true;
                break;
            }
            vm.roll(sb + 257); // let it expire
            _age(514);
            v1.esc.assignVerifier(id); // expired seed: costs an attempt now
        }
        emit Tries(peeks);
        assertTrue(peeks <= v1.esc.maxVerifierAttempts(), "grinding capped at maxVerifierAttempts peeks");
        if (!drawn) assertEq(_jobStatus(v1, id), uint256(EscrowBase.JobStatus.Resolved), "split 50/50 after the attempts, no colluder");
    }

    // =========================================================== RT3-02 tip recipient capture breaks H1
    function test_RT3_02_captured_tip_recipient_gets_no_cover_BLOCKED() public {
        vm.prank(address(pr)); // a captured tip recipient (now class G, RT1-08) ...
        v1.esc.setTip(attacker, 200);
        uint256 id = _job(20e6);
        vm.roll(vm.getBlockNumber() + 1);
        v1.esc.assignVerifier(id);
        (address first,,,,,) = _ch(id);
        vm.prank(first);
        v1.esc.submitVerdict(id, false, bytes32(0));
        usdc.mint(provider, 10e6);
        vm.startPrank(provider);
        usdc.approve(address(v1.app), 10e6);
        v1.app.appeal(id);
        vm.stopPrank();
        vm.roll(vm.getBlockNumber() + 1);
        v1.app.assignVerifier(id);
        (,,,,,,,,, address second,,) = v1.app.rounds(id);
        vm.prank(second);
        v1.app.submitVerdict(id, true, bytes32(0));
        vm.roll(vm.getBlockNumber() + 1);
        v1.app.assignVerifier(id);
        (,,,,,,,,, address third,,) = v1.app.rounds(id);
        uint256 a0 = usdc.balanceOf(attacker);
        uint256 k0 = usdc.balanceOf(TIP);
        uint256 s0 = v1.reg.stakeOf(second);
        vm.prank(third);
        v1.app.submitVerdict(id, false, bytes32(0));
        uint256 slashed = s0 - v1.reg.stakeOf(second);
        assertTrue(slashed > 0, "V2 cover slashed as before");
        assertEq(usdc.balanceOf(attacker) - a0, 0, "... but none of it reaches the (captured) tip recipient");
        assertTrue(v1.esc.slashSink() == TIP, "sink fixed at construction");
        assertTrue(usdc.balanceOf(TIP) - k0 >= slashed, "the cover goes to the fixed protocol sink");
    }
}
