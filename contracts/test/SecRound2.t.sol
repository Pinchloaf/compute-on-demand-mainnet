// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Security hardening round 2 (2026-12-06) CO-1 PoC, INVERTED by the contract batch (2026-12-12): with only 2 verifiers
// the appeal verifier used to be "the other one", so a provider running one verifier wallet could overturn an honest
// verdict and take the honest verifier's 24 USDC cover. Now the appeal verifier locks its own cover and a disagreement
// needs a third verifier (2-of-3). With no third verifier the appeal lapses: verdict stands, nobody is slashed, the
// colluder gains nothing.
import {AuditRegression} from "./AuditRegression.t.sol";
import {JobEscrow} from "../src/JobEscrow.sol";

contract SecRound2 is AuditRegression {
    function test_CO1_fixed_colluding_appeal_verifier_cannot_slash_honest_verifier() public {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 50e6); // provider's own verifier wallet
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 50e6);
        _age();
        uint256 id = _job(20e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage")); // the provider cheats
        vm.prank(buyer);
        esc.challenge(id);
        address honestV = _assign(id);
        address colluder = _other(honestV, sybil, honest);
        vm.prank(honestV);
        esc.submitVerdict(id, false, bytes32(0)); // correct verdict: garbage
        uint256 coalition0 = usdc.balanceOf(provider) + reg.stakeOf(provider) + usdc.balanceOf(colluder) + reg.stakeOf(colluder);
        uint256 honest0 = reg.stakeOf(honestV) + usdc.balanceOf(honestV);
        usdc.mint(provider, 2e6);
        coalition0 += 2e6;
        vm.startPrank(provider);
        usdc.approve(address(appeals), 2e6);
        appeals.appeal(id);
        vm.stopPrank();
        _nextBlock();
        appeals.assignVerifier(id);
        (,,,,,,,,, address second,,) = appeals.rounds(id);
        assertTrue(second == colluder, "with 2 verifiers the appeal verifier is the colluder");
        vm.prank(colluder);
        appeals.submitVerdict(id, true, bytes32(0)); // false "provider correct"
        // no third verifier exists: the tiebreak draw comes up empty maxVerifierAttempts times -> lapse
        _nextBlock();
        appeals.assignVerifier(id);
        _nextBlock();
        appeals.assignVerifier(id);
        (uint8 state,,,,,,,,,,,) = appeals.rounds(id);
        assertTrue(state == 2, "appeal closed (lapsed)");
        uint256 coalition1 = usdc.balanceOf(provider) + reg.stakeOf(provider) + usdc.balanceOf(colluder) + reg.stakeOf(colluder);
        uint256 honest1 = reg.stakeOf(honestV) + usdc.balanceOf(honestV);
        assertEq(honest1, honest0, "FIXED: the honest verifier loses nothing");
        assertTrue(coalition1 <= coalition0, "FIXED: the cheating provider + colluder gain nothing");
        assertEq(reg.locked(honestV) + reg.locked(colluder), 0, "covers unlocked");
    }
}
