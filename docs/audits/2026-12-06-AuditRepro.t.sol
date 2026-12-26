// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// PARKED (pilot-fixes, 2026-12-06): all six are CONTRACT findings (#1 #3 #9 #10a #10b #11) for the audit-gated mainnet
// contract batch, so they are kept out of the default `forge test` run (like docs/audits/2026-12-03-AuditPoC.t.sol).
// To run: cp docs/audits/2026-12-06-AuditRepro.t.sol contracts/test/AuditRepro.t.sol && cd contracts && forge test --mc AuditRepro
// External-audit reproductions (audit-repro scratch branch, 2026-12-06). NO contract changes. Every test asserts the SAFE
// outcome, so it FAILS on 5e6d1ed when the audit finding is real. (The existing SecRound2 / LaunchTokenRisks PoCs assert the
// exploit and PASS; these are their inverses, written so a future fix flips them green.)
import {AuditRegression} from "./AuditRegression.t.sol";
import {LaunchTokenRisksTest} from "./LaunchTokenRisks.t.sol";
import {JobEscrow} from "../src/JobEscrow.sol";

contract AuditReproEscrow is AuditRegression {
    // #1: colluding appeal verifier must not be able to take an honest verifier's cover.
    function test_audit1_colluding_appeal_does_not_slash_honest_verifier() public {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 30e6);
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 30e6);
        _age();
        uint256 id = _job(20e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        esc.challenge(id);
        address honestV = _assign(id);
        address colluder = _other(honestV, sybil, honest);
        vm.prank(honestV);
        esc.submitVerdict(id, false, bytes32(0)); // correct
        uint256 honest0 = reg.stakeOf(honestV) + usdc.balanceOf(honestV);
        usdc.mint(provider, 2e6);
        vm.startPrank(provider);
        usdc.approve(address(appeals), 2e6);
        appeals.appeal(id);
        vm.stopPrank();
        vm.roll(block.number + 1);
        appeals.assignVerifier(id);
        vm.prank(colluder);
        appeals.submitVerdict(id, true, bytes32(0)); // false "provider correct"
        uint256 honest1 = reg.stakeOf(honestV) + usdc.balanceOf(honestV);
        assertEq(honest0 - honest1, 0, "AUDIT#1: the honest verifier lost its cover to a one-person appeal verdict");
    }

    // #3: a job that was disputable when the buyer looked must not be created non-disputable (no minimum-protection argument exists).
    function test_audit3_createJob_cannot_silently_downgrade_dispute_protection() public {
        _strict();
        _reg(v1, hex"00240801122088", uint256(1) << CAP_CPU, 10e6);
        _reg(v2, hex"00240801122089", uint256(1) << CAP_CPU, 10e6);
        _age();
        assertTrue(esc.verifierAvailable(CAP_CPU, buyer, provider), "buyer saw protection at quote time");
        vm.prank(v1);
        reg.deactivate(); // verifiers leave between the buyer's check and its createJob tx (any ordering gap)
        vm.prank(v2);
        reg.deactivate();
        uint256 b0 = usdc.balanceOf(buyer);
        vm.prank(buyer);
        try esc.createJob(provider, 5e6, T + 600, keccak256("spec"), CAP_CPU) returns (uint256 id) {
            vm.prank(provider);
            esc.commitResult(id, keccak256("garbage"));
            bool canChallenge = esc.disputable(id);
            assertTrue(canChallenge, "AUDIT#3: job created with disputable=false; buyer cannot challenge garbage (createJob has no minProtection argument)");
        } catch {
            assertEq(usdc.balanceOf(buyer), b0, "reverted: nothing locked");
        }
    }

    // #9: buyer-controlled verifiers that switch off after the result must not give the buyer the work for free.
    function test_audit9_buyer_controlled_verifiers_leaving_does_not_refund_honest_work() public {
        _strict();
        _reg(v1, hex"00240801122088", uint256(1) << CAP_CPU, 10e6); // buyer's own verifier wallets
        _reg(v2, hex"00240801122089", uint256(1) << CAP_CPU, 10e6);
        _age();
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 id = _job(5e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("honest result")); // the work was done and delivered off-chain
        vm.prank(v1);
        reg.deactivate();
        vm.prank(v2);
        reg.deactivate();
        vm.prank(buyer);
        esc.challenge(id);
        assertTrue(b0 - usdc.balanceOf(buyer) > 0, "AUDIT#9: buyer received the honest result and was refunded in full, no bond, no penalty");
    }
}

contract AuditReproToken is LaunchTokenRisksTest {
    // #10a: a blocklisted provider must not strand the buyer's release (settlement should credit, not push).
    function test_audit10a_blocklisted_provider_does_not_block_settlement() public {
        uint256 id = _committedJob(10e6);
        tk.blacklist(prov, true);
        vm.prank(buyer);
        try esc.release(id) {} catch { fail("AUDIT#10: release reverts for a blocklisted provider; escrow stranded (no pull-payment)"); }
    }

    // #10b: a blocklisted tip recipient must not block unrelated jobs' payouts.
    function test_audit10b_blocklisted_tip_recipient_does_not_block_unrelated_payouts() public {
        uint256 id = _committedJob(10e6);
        tk.blacklist(tipTo, true);
        vm.prank(buyer);
        try esc.release(id) {} catch { fail("AUDIT#10: every payout reverts while the tip recipient is blocklisted"); }
    }

    // #11: a plain token transfer to the escrow must not consume marketplace capacity.
    function test_audit11_donation_does_not_fill_launch_cap() public {
        uint256 cap = esc.maxEscrowBalance();
        tk.mint(address(0xBAD), cap);
        vm.prank(address(0xBAD));
        tk.transfer(address(esc), cap);
        vm.prank(buyer);
        try esc.createJob(prov, 1e6, block.timestamp + 600, bytes32(0), 0) {} catch { fail("AUDIT#11: a donation of the whole cap blocks every new job"); }
    }
}
