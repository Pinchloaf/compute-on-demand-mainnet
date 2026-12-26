// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Darren's findings t245u (2026-12-12), written as repros first (run against 788de4f, then the batch).
//  H1: a wrong verdict must cost the verifier more than the attack gains; the judgeable job value is capped at about half
//      of a verifier's free stake; enough verifiers exist at hire time that the provider can always appeal.
//  H2: no stake that backs an open job or a pending verdict (provider deposit, first / appeal verifier cover) can be pulled.
import {AuditRegression} from "./AuditRegression.t.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {IERC20} from "../src/IERC20.sol";

interface VmBn {
    function getBlockNumber() external view returns (uint256);
}

contract H1H2Repro is AuditRegression {
    address h1 = address(0x7E6);
    address h2 = address(0x7E7);

    function _nb() internal {
        vm.roll(VmBn(address(vm)).getBlockNumber() + 1);
    }

    function _pool() internal {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 30e6); // the buyer's own verifier wallet
        _reg(h1, hex"0024080112209c", uint256(1) << CAP_CPU, 30e6);
        _reg(h2, hex"0024080112209d", uint256(1) << CAP_CPU, 30e6);
        _age();
    }

    // ------------------------------------------------------------------ H1
    function test_H1_judgeable_value_is_at_most_half_the_cover() public {
        _pool();
        uint256 id = _job(5e6, CAP_CPU);
        assertTrue(esc.disputable(id), "disputable");
        (,,,, uint128 cover) = esc.terms(id);
        assertTrue(cover >= 2 * 5e6, "H1: a verifier must lock at least 2x the job value it judges");
    }

    function test_H1_default_needs_three_verifiers_so_an_appeal_and_tiebreak_exist() public {
        JobEscrow fresh = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        assertEq(fresh.minDisputeVerifiers(), 3, "H1: default must require V1 + appeal + tiebreak verifiers at hire time");
    }

    /// The buyer's own wallet is drawn first and rules an honest result "wrong". The provider appeals; honest verifiers
    /// overturn it. The buyer + its verifier must end up worse off than simply paying for the job by MORE than the job value.
    function test_H1_buyer_sybil_false_verdict_caught_costs_more_than_the_job() public {
        _pool();
        uint256 id = _job(5e6, CAP_CPU);
        _commit(id); // honest result
        vm.prank(buyer);
        esc.challenge(id);
        vm.startPrank(address(esc)); // honest verifiers busy at the draw so the sybil is drawn first
        reg.lock(h1, 25e6);
        reg.lock(h2, 25e6);
        vm.stopPrank();
        address v = _assign(id);
        assertTrue(v == sybil, "sybil drawn");
        vm.startPrank(address(esc));
        reg.unlock(h1, 25e6);
        reg.unlock(h2, 25e6);
        vm.stopPrank();
        uint256 c0 = usdc.balanceOf(buyer) + 5e6 + esc.bondFor(buyer, 5e6) + usdc.balanceOf(sybil) + reg.stakeOf(sybil); // before the job's money left
        uint256 p0 = usdc.balanceOf(provider) + reg.stakeOf(provider);
        vm.prank(sybil);
        esc.submitVerdict(id, false, bytes32(0));
        usdc.mint(provider, 1e6);
        vm.startPrank(provider);
        usdc.approve(address(appeals), 1e6);
        appeals.appeal(id);
        vm.stopPrank();
        _nb();
        appeals.assignVerifier(id);
        for (uint256 r = 0; r < 2; r++) {
            for (uint256 k = 0; k < 2; k++) {
                address h = k == 0 ? h1 : h2;
                vm.prank(h);
                (bool ok,) = address(appeals).call(abi.encodeWithSignature("submitVerdict(uint256,bool,bytes32)", id, true, bytes32(0)));
                ok;
            }
            _nb();
            (bool ok2,) = address(appeals).call(abi.encodeWithSignature("assignVerifier(uint256)", id)); // tiebreak draw (batch)
            ok2;
        }
        uint256 c1 = usdc.balanceOf(buyer) + usdc.balanceOf(sybil) + reg.stakeOf(sybil);
        uint256 p1 = usdc.balanceOf(provider) + reg.stakeOf(provider) + 1e6;
        // honest baseline: the buyer pays 5 for the job. Caught attack must be worse than baseline by more than the job value.
        assertTrue(c1 + 5e6 + 5e6 <= c0, "H1: caught false verdict must cost buyer+verifier more than baseline + job value");
        assertTrue(p1 >= p0 + 5e6, "provider compensated at least the job amount");
    }

    // ------------------------------------------------------------------ H2
    /// Provider tries to pull its whole stake during a 30-day job (unbonding is 7 days), then commits junk.
    function test_H2_provider_cannot_pull_deposit_mid_job() public {
        _pool();
        uint256 b0 = usdc.balanceOf(buyer);
        vm.prank(buyer);
        (bool okc, bytes memory d) = address(esc).call(abi.encodeWithSignature("createJob(address,uint256,uint256,bytes32,uint8,bool)", provider, 5e6, T + 29 days, keccak256("spec"), CAP_CPU, false));
        if (!okc) {
            vm.prank(buyer);
            (okc, d) = address(esc).call(abi.encodeWithSignature("createJob(address,uint256,uint256,bytes32,uint8)", provider, 5e6, T + 29 days, keccak256("spec"), CAP_CPU));
        }
        require(okc, "createJob");
        uint256 id = abi.decode(d, (uint256));
        assertTrue(esc.disputable(id), "disputable");
        uint256 st = reg.stakeOf(provider);
        vm.prank(provider);
        (bool pulled,) = address(reg).call(abi.encodeWithSignature("requestUnstake(uint256)", st));
        T += 8 days; // the 7-day unbonding has passed; the job runs for 29 days
        vm.warp(T);
        if (pulled) {
            // batch (SWEEP-C2): the deposit is locked at commit, so a provider that pulled it can no longer commit
            // anything: the junk never becomes payable and the buyer is refunded at the deadline.
            vm.prank(provider);
            reg.withdrawStake();
            vm.prank(provider);
            (bool committed,) = address(esc).call(abi.encodeWithSignature("commitResult(uint256,bytes32)", id, keccak256("junk")));
            assertTrue(!committed, "H2: provider committed junk after pulling its deposit");
            T += 22 days;
            vm.warp(T);
            esc.refund(id);
        } else {
            vm.prank(provider);
            esc.commitResult(id, keccak256("junk"));
            vm.prank(buyer);
            esc.challenge(id);
            address v = _assign(id);
            vm.prank(v);
            esc.submitVerdict(id, false, bytes32(0));
        }
        assertEq(usdc.balanceOf(buyer), b0, "H2: buyer made whole; junk never paid");
    }

    /// H2 after commit: the deposit backing a committed (still disputable) job cannot be unstaked.
    function test_H2_provider_cannot_pull_deposit_after_commit() public {
        _pool();
        uint256 id = _job(5e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("junk"));
        uint256 st = reg.stakeOf(provider);
        vm.prank(provider);
        (bool pulled,) = address(reg).call(abi.encodeWithSignature("requestUnstake(uint256)", st));
        assertTrue(!pulled, "H2: provider pulled the deposit backing a committed job");
    }

    function test_H2_first_verifier_cannot_pull_cover_while_verdict_pending() public {
        _pool();
        uint256 id = _job(5e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        esc.challenge(id);
        address v = _assign(id);
        vm.prank(v);
        (bool pulled,) = address(reg).call(abi.encodeWithSignature("requestUnstake(uint256)", reg.stakeOf(v)));
        assertTrue(!pulled, "H2: first verifier pulled its cover before its verdict");
    }

    function test_H2_appeal_verifier_cannot_pull_stake_while_appeal_pending() public {
        _pool();
        uint256 id = _job(5e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("junk"));
        vm.prank(buyer);
        esc.challenge(id);
        address v = _assign(id);
        vm.prank(v);
        esc.submitVerdict(id, false, bytes32(0));
        usdc.mint(provider, 1e6);
        vm.startPrank(provider);
        usdc.approve(address(appeals), 1e6);
        appeals.appeal(id);
        vm.stopPrank();
        _nb();
        appeals.assignVerifier(id);
        (bool okr, bytes memory rd) = address(appeals).staticcall(abi.encodeWithSignature("rounds(uint256)", id));
        require(okr, "rounds");
        // 788de4f: 10-word Round (verifier at 7); batch: 12-word Round (verifier at 9)
        uint256 idx = rd.length == 320 ? 7 : 9;
        address second;
        assembly { second := mload(add(add(rd, 32), mul(idx, 32))) }
        assertTrue(second != address(0) && second != v, "appeal verifier drawn");
        uint256 stv = reg.stakeOf(second);
        vm.prank(second);
        (bool pulled,) = address(reg).call(abi.encodeWithSignature("requestUnstake(uint256)", stv));
        assertTrue(!pulled, "H2: appeal verifier could unstake (its verdict was unbacked) while the appeal was pending");
    }
}
