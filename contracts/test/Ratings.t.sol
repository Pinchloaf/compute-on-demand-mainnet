// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Base} from "./Base.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC20} from "../src/IERC20.sol";
import {ProviderRegistry} from "../src/ProviderRegistry.sol";
import {Reputation} from "../src/Reputation.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {QualityRatings, IEscrowJobs, IRegistryView} from "../src/QualityRatings.sol";

contract RatingsTest is Base {
    address constant TIP = 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3;
    MockUSDC usdc;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    QualityRatings qr;
    address owner = address(0xA11CE);
    uint256 buyerKey = 0xB0B;
    address buyer;
    address p1 = address(0xC0DE);
    address p2 = address(0xC0D2);
    address p3 = address(0xC0D3);
    address stranger = address(0x5555);

    function setUp() public {
        buyer = vm.addr(buyerKey);
        usdc = new MockUSDC();
        reg = new ProviderRegistry(owner, IERC20(address(usdc)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        vm.startPrank(owner);
        reg.setParams(10e6, 7 days, address(esc));
        rep.setWriter(address(esc));
        vm.stopPrank();
        // min 0.01, max 5 per job, 20 per (provider, buyer), diversity needs stake >= 10, 30 days
        qr = new QualityRatings(IEscrowJobs(address(esc)), IRegistryView(address(reg)), 10_000, 5e6, 20e6, 10e6, 30 days);
        _provider(p1, hex"01");
        _provider(p2, hex"02");
        _provider(p3, hex"03");
        _fund(buyer);
        _fund(stranger);
    }

    function _provider(address p, bytes memory pid) internal {
        usdc.mint(p, 100e6);
        vm.startPrank(p);
        usdc.approve(address(reg), 10e6);
        reg.register(pid, "llm", 10e6, 0xFF);
        usdc.approve(address(esc), 100e6);
        vm.stopPrank();
    }

    function _fund(address b) internal {
        usdc.mint(b, 1000e6);
        vm.prank(b);
        usdc.approve(address(esc), 1000e6);
    }

    function _paid(address b, address p, uint256 amount) internal returns (uint256 id) {
        id = _committed(b, p, amount);
        vm.prank(b);
        esc.release(id);
    }

    function _committed(address b, address p, uint256 amount) internal returns (uint256 id) {
        vm.prank(b);
        id = esc.createJob(p, amount, block.timestamp + 600, keccak256("spec"), 1, false);
        vm.prank(p);
        esc.commitResult(id, keccak256("r"));
    }

    function _agg(address p) internal view returns (uint256 w, uint256 ws, uint256 n, uint256 raters, uint256 ignored) {
        return qr.score(p);
    }

    function test_paid_buyer_rates_once_new_buyer_counts_one_third() public {
        uint256 id = _paid(buyer, p1, 3e6);
        vm.prank(buyer);
        uint256 w = qr.rate(id, 5, bytes32(0));
        assertEq(w, 1e6, "fresh buyer: 1/3 of 3 USDC");
        (uint256 wt, uint256 ws, uint256 n, uint256 raters,) = _agg(p1);
        assertEq(wt, 1e6, "weight");
        assertEq(ws, 5e6, "weighted stars");
        assertEq(n, 1, "ratings");
        assertEq(raters, 1, "raters");
        assertEq(qr.ratingOf(id), 5, "stored");
        vm.prank(buyer);
        vm.expectRevert(bytes("already rated"));
        qr.rate(id, 1, bytes32(0));
    }

    function test_only_paid_jobs_can_be_rated() public {
        vm.prank(buyer);
        uint256 funded = esc.createJob(p1, 1e6, block.timestamp + 600, keccak256("s"), 1, false);
        vm.prank(buyer);
        vm.expectRevert(bytes("job not paid"));
        qr.rate(funded, 1, bytes32(0));
        uint256 committed = _committed(buyer, p1, 1e6);
        vm.prank(buyer);
        vm.expectRevert(bytes("job not paid"));
        qr.rate(committed, 1, bytes32(0));
        // refunded: never committed, past deadline
        vm.warp(block.timestamp + 601);
        esc.refund(funded);
        vm.prank(buyer);
        vm.expectRevert(bytes("job not paid"));
        qr.rate(funded, 1, bytes32(0));
        // a job id that does not exist
        vm.prank(buyer);
        vm.expectRevert(bytes("not buyer"));
        qr.rate(999, 5, bytes32(0));
    }

    function test_only_the_buyer_and_valid_stars_and_window_and_dust() public {
        uint256 id = _paid(buyer, p1, 1e6);
        vm.prank(stranger);
        vm.expectRevert(bytes("not buyer"));
        qr.rate(id, 1, bytes32(0));
        vm.prank(p1);
        vm.expectRevert(bytes("not buyer"));
        qr.rate(id, 5, bytes32(0));
        vm.startPrank(buyer);
        vm.expectRevert(bytes("stars 1-5"));
        qr.rate(id, 0, bytes32(0));
        vm.expectRevert(bytes("stars 1-5"));
        qr.rate(id, 6, bytes32(0));
        vm.stopPrank();
        uint256 dust = _paid(buyer, p1, 9_999);
        vm.prank(buyer);
        vm.expectRevert(bytes("job too small to rate"));
        qr.rate(dust, 1, bytes32(0));
        vm.warp(block.timestamp + 30 days + 1);
        vm.prank(buyer);
        vm.expectRevert(bytes("rating window closed"));
        qr.rate(id, 4, bytes32(0));
    }

    function test_diversity_full_weight_after_two_other_staked_providers() public {
        vm.startPrank(buyer);
        uint256 a = _paidAs(p2, 1e6);
        assertEq(qr.rate(a, 4, bytes32(0)), 333333, "first provider: 1/3");
        uint256 b = _paidAs(p3, 1e6);
        assertEq(qr.rate(b, 4, bytes32(0)), 666666, "second: 2/3");
        uint256 c = _paidAs(p1, 3e6);
        assertEq(qr.rate(c, 2, bytes32(0)), 3e6, "third provider: full weight");
        uint256 d = _paidAs(p1, 3e6);
        assertEq(qr.rate(d, 2, bytes32(0)), 3e6, "same provider again: still full (2 others)");
        vm.stopPrank();
        (,, uint256 n, uint256 raters,) = _agg(p1);
        assertEq(n, 2, "two ratings");
        assertEq(raters, 1, "one rater");
    }

    function _paidAs(address p, uint256 amount) internal returns (uint256 id) {
        vm.stopPrank();
        id = _paid(buyer, p, amount);
        vm.startPrank(buyer);
    }

    function test_weight_capped_per_job_and_per_buyer() public {
        // make the buyer diverse first
        vm.startPrank(buyer);
        qr.rate(_paidAs(p2, 1e6), 5, bytes32(0));
        qr.rate(_paidAs(p3, 1e6), 5, bytes32(0));
        assertEq(qr.rate(_paidAs(p1, 50e6), 5, bytes32(0)), 5e6, "per-job cap 5");
        uint256 total = 5e6;
        for (uint256 i = 0; i < 5; i++) total += qr.rate(_paidAs(p1, 5e6), 5, bytes32(0));
        vm.stopPrank();
        assertEq(total, 20e6, "per-buyer cap 20");
        (uint256 wt,,,,) = _agg(p1);
        assertEq(wt, 20e6, "agg capped");
    }

    function test_registered_provider_rating_a_competitor_counts_zero() public {
        uint256 id = _paid(p2, p1, 5e6); // p2 (an active provider) buys from p1 to down-rate it
        vm.prank(p2);
        assertEq(qr.rate(id, 1, bytes32(0)), 0, "competitor weight 0");
        (uint256 wt,, uint256 n,, uint256 ignored) = _agg(p1);
        assertEq(wt, 0, "no weight");
        assertEq(n, 0, "not counted");
        assertEq(ignored, 1, "recorded as ignored");
    }

    function test_rate_with_sig_gasless_single_use() public {
        uint256 id = _paid(buyer, p1, 3e6);
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", qr.DOMAIN_SEPARATOR(), keccak256(abi.encode(qr.RATE_TYPEHASH(), id, uint8(4), bytes32("n")))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, digest);
        bytes memory sig = abi.encodePacked(r, s, v);
        vm.prank(stranger); // the relayer
        assertEq(qr.rateWithSig(id, 4, bytes32("n"), sig), 1e6, "relayed rating");
        vm.prank(stranger);
        vm.expectRevert(bytes("already rated"));
        qr.rateWithSig(id, 4, bytes32("n"), sig);
        // a signature over different stars recovers another address -> not buyer
        uint256 id2 = _paid(buyer, p1, 3e6);
        vm.prank(stranger);
        vm.expectRevert(bytes("not buyer"));
        qr.rateWithSig(id2, 1, bytes32("n"), sig);
    }
}
