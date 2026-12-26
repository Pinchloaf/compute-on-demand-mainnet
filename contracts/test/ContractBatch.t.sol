// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Contract batch 2026-12-12: tests for every new path (audit #1 #3 #9 #10 #11, CO-4, E-1 relay fee, module isolation).
import {AuditRegression} from "./AuditRegression.t.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EscrowBase} from "../src/EscrowBase.sol";
import {EscrowDisputes} from "../src/EscrowDisputes.sol";

contract ContractBatchTest is AuditRegression {
    address h2 = address(0x7E5);
    uint256 constant K1 = 0xA11;
    uint256 constant K2 = 0xA12;
    uint256 constant K3 = 0xA13;

    event WindowsSet(uint64 disputeWindow, uint64 verifyWindow, uint64 claimWindow, uint64 challengeCooldown);
    event ChallengeParamsSet(uint16 bondBps, uint128 bondMin, uint16 verifierShareBps, uint8 maxAttempts, uint8 repeatLosses);
    event ArbiterSet(address arbiter);
    event RelayFeePaid(address indexed buyer, address indexed relayer, uint256 fee);

    function _three() internal {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 50e6);
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"0024080112209b", uint256(1) << CAP_CPU, 50e6);
        _age();
    }

    function _threeKeyed() internal {
        _strict();
        _reg(vm.addr(K1), hex"00240801122091", uint256(1) << CAP_CPU, 50e6);
        _reg(vm.addr(K2), hex"00240801122092", uint256(1) << CAP_CPU, 50e6);
        _reg(vm.addr(K3), hex"00240801122093", uint256(1) << CAP_CPU, 50e6);
        _age();
    }

    function _keyOf(address a) internal returns (uint256) {
        if (a == vm.addr(K1)) return K1;
        if (a == vm.addr(K2)) return K2;
        return K3;
    }

    /// garbage result, first verifier rules "provider wrong" (correct); returns the first verifier.
    function _garbageVerdict() internal returns (uint256 id, address first) {
        id = _job(20e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        esc.challenge(id);
        first = _assign(id);
        vm.prank(first);
        esc.submitVerdict(id, false, bytes32(0));
    }

    function _appeal(address who, uint256 id) internal {
        usdc.mint(who, 2e6);
        vm.startPrank(who);
        usdc.approve(address(appeals), 2e6);
        appeals.appeal(id);
        vm.stopPrank();
    }

    function _drawAppeal(uint256 id) internal returns (address v) {
        _nextBlock();
        appeals.assignVerifier(id);
        (,,,,,,,,, v,,) = appeals.rounds(id);
    }

    function _locks() internal view returns (uint256) {
        return reg.locked(sybil) + reg.locked(honest) + reg.locked(h2);
    }

    // ================================================================== audit #1: 2-of-3 appeals
    /// V1 right, V2 (the provider's accomplice) dissents, V3 sides with V1: V2's whole cover is slashed to V1.
    function test_batch_appeal_upheld_2of3_slashes_dissenting_second() public {
        _three();
        (uint256 id, address first) = _garbageVerdict();
        assertEq(esc.owed(), 0, "escrow side fully settled by the first verdict");
        _appeal(provider, id);
        address second = _drawAppeal(id);
        assertEq(reg.locked(second), 44e6, "V2 posts its own collateral");
        vm.prank(second);
        appeals.submitVerdict(id, true, bytes32(0)); // lie
        address third = _drawAppeal(id);
        assertTrue(third != first && third != second, "V3 is new");
        uint256 f0 = usdc.balanceOf(first);
        uint256 t0 = usdc.balanceOf(third);
        uint256 p0 = usdc.balanceOf(provider);
        uint256 tip0 = usdc.balanceOf(esc.tipRecipient());
        vm.prank(third);
        appeals.submitVerdict(id, false, bytes32(0));
        assertEq(reg.stakeOf(second), 6e6, "dissenting V2 slashed its 44 USDC cover");
        assertEq(reg.stakeOf(first), 50e6, "V1 untouched");
        assertEq(usdc.balanceOf(third) - t0, 1e6, "V3 fee");
        assertEq(usdc.balanceOf(first) - f0, 1e6, "V1: rest of the bond only (H1: no windfall)");
        assertEq(usdc.balanceOf(esc.tipRecipient()) - tip0, 44e6, "H1: V2's slashed cover goes to the protocol");
        assertEq(usdc.balanceOf(provider), p0, "appellant's bond forfeited");
        assertEq(_locks(), 0, "all locks released");
        assertEq(usdc.balanceOf(address(appeals)), 0, "appeals contract holds nothing");
        (uint8 state,,,,,,,,,,,) = appeals.rounds(id);
        assertTrue(state == 2, "closed");
        vm.expectRevert(bytes("not the verifier / too late"));
        vm.prank(third);
        appeals.submitVerdict(id, false, bytes32(0));
    }

    /// Tiebreak verifier silent twice: the appeal lapses; verdict stands, nobody slashed, bond back, locks released.
    function test_batch_tiebreak_silent_lapses() public {
        _three();
        (uint256 id, address first) = _garbageVerdict();
        _appeal(provider, id);
        address second = _drawAppeal(id);
        vm.prank(second);
        appeals.submitVerdict(id, true, bytes32(0));
        address third = _drawAppeal(id);
        assertEq(reg.locked(third), 44e6, "V3 cover locked");
        vm.expectRevert(bytes("not timed out"));
        appeals.verifierTimeout(id);
        T += 1 hours + 1;
        vm.warp(T);
        appeals.verifierTimeout(id); // attempt 1 of 2 -> re-draw
        assertEq(reg.locked(third), 0, "silent V3 unlocked");
        address again = _drawAppeal(id);
        assertTrue(again == third, "only candidate left");
        T += 1 hours + 1;
        vm.warp(T);
        uint256 p0 = usdc.balanceOf(provider);
        appeals.verifierTimeout(id); // attempt 2 -> lapse
        assertEq(usdc.balanceOf(provider) - p0, 2e6, "bond back");
        assertEq(reg.stakeOf(first) + reg.stakeOf(second) + reg.stakeOf(third), 150e6, "nobody slashed");
        assertEq(_locks(), 0, "all locks released");
    }

    /// V2 agrees with V1 at stage 2: no third verifier, appeal fails (existing upheld path keeps working).
    function test_batch_appeal_agreeing_second_closes_without_third() public {
        _three();
        (uint256 id, address first) = _garbageVerdict();
        _appeal(provider, id);
        address second = _drawAppeal(id);
        vm.prank(second);
        appeals.submitVerdict(id, false, bytes32(0));
        (uint8 state, uint8 stage,,,,,,,,,,) = appeals.rounds(id);
        assertTrue(state == 2 && stage == 2, "closed at stage 2");
        assertEq(reg.locked(first) + reg.locked(second), 0, "both covers unlocked");
    }

    /// No eligible appeal verifier with enough free stake: appeal refused up front.
    function test_batch_appeal_needs_a_verifier_with_full_cover() public {
        _strict();
        _reg(sybil, hex"00240801122099", uint256(1) << CAP_CPU, 50e6);
        _reg(honest, hex"0024080112209a", uint256(1) << CAP_CPU, 50e6);
        _reg(h2, hex"0024080112209b", uint256(1) << CAP_CPU, 50e6);
        _age();
        (uint256 id, address first) = _garbageVerdict();
        // every other verifier's stake is tied up below the 24 USDC cover
        vm.startPrank(address(esc));
        if (first != sybil) reg.lock(sybil, 10e6);
        if (first != honest) reg.lock(honest, 10e6);
        if (first != h2) reg.lock(h2, 10e6);
        vm.stopPrank();
        usdc.mint(provider, 2e6);
        vm.startPrank(provider);
        usdc.approve(address(appeals), 2e6);
        vm.expectRevert(bytes("no verifier available"));
        appeals.appeal(id);
        vm.stopPrank();
    }

    /// Relayed appeal verdicts: the signature covers the stage, so a stage-2 signature cannot be replayed at stage 3.
    function test_batch_appeal_verdict_with_sig_signs_the_stage() public {
        _threeKeyed();
        uint256 id = _job(20e6, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        esc.challenge(id);
        address first = _assign(id);
        vm.prank(first);
        esc.submitVerdict(id, false, bytes32(0));
        _appeal(provider, id);
        address second = _drawAppeal(id);
        bytes32 th = appeals.VERDICT_TYPEHASH();
        bytes32 wrongStage = keccak256(abi.encode(th, id, uint8(3), true, bytes32(0)));
        bytes memory bad = _sig(_keyOf(second), keccak256(abi.encodePacked("\x19\x01", appeals.DOMAIN_SEPARATOR(), wrongStage)));
        vm.prank(relayer);
        vm.expectRevert(bytes("not the verifier / too late"));
        appeals.submitVerdictWithSig(id, true, bytes32(0), bad);
        bytes32 sh = keccak256(abi.encode(th, id, uint8(2), true, bytes32(0)));
        bytes memory good = _sig(_keyOf(second), keccak256(abi.encodePacked("\x19\x01", appeals.DOMAIN_SEPARATOR(), sh)));
        vm.prank(relayer);
        appeals.submitVerdictWithSig(id, true, bytes32(0), good);
        (, uint8 stage,,,,,,,,,, address sec) = appeals.rounds(id);
        assertTrue(stage == 3 && sec == second, "relayed dissent opened the tiebreak");
    }

    // ================================================================== audit #3: requireDisputable
    function test_batch_requireDisputable_reverts_instead_of_downgrading() public {
        _strict(); // 2 verifiers needed, none registered
        vm.prank(buyer);
        vm.expectRevert(bytes("job would not be disputable"));
        esc.createJob(provider, 5e6, T + 600, keccak256("spec"), CAP_CPU, true);
        assertEq(esc.owed(), 0, "nothing locked");
        vm.prank(buyer);
        uint256 id = esc.createJob(provider, 5e6, T + 600, keccak256("spec"), CAP_CPU, false);
        assertTrue(!esc.disputable(id), "explicit opt-out still allowed");
    }

    function test_batch_requireDisputable_is_signed_in_gasless_requests() public {
        _strict();
        uint256 exp = T + 1 days;
        bytes32 th = esc.JOB_REQUEST_TYPEHASH();
        bytes memory sig = _sig(buyerKey, _escDigest(keccak256(abi.encode(th, buyer, provider, uint256(1e6), T + 600, keccak256("a"), CAP_CPU, true, uint256(0), uint256(1), exp))));
        vm.prank(relayer);
        vm.expectRevert(bytes("job would not be disputable"));
        esc.createJobWithSig(buyer, provider, 1e6, T + 600, keccak256("a"), CAP_CPU, true, 0, 1, exp, sig, 0, 0, 0, 0, bytes32(0), bytes32(0));
        vm.prank(relayer); // a relayer cannot strip the flag: the signature no longer matches
        vm.expectRevert(bytes("bad buyer signature"));
        esc.createJobWithSig(buyer, provider, 1e6, T + 600, keccak256("a"), CAP_CPU, false, 0, 1, exp, sig, 0, 0, 0, 0, bytes32(0), bytes32(0));
    }

    // ================================================================== E-1: relay fee
    function test_batch_relay_fee_bounded_by_signed_max() public {
        uint256 exp = T + 1 days;
        bytes32 th = esc.JOB_REQUEST_TYPEHASH();
        bytes memory sig = _sig(buyerKey, _escDigest(keccak256(abi.encode(th, buyer, provider, uint256(1e6), T + 600, keccak256("f"), CAP_CPU, false, uint256(50_000), uint256(5), exp))));
        vm.prank(relayer);
        vm.expectRevert(bytes("relay fee above max"));
        esc.createJobWithSig(buyer, provider, 1e6, T + 600, keccak256("f"), CAP_CPU, false, 50_000, 5, exp, sig, 50_001, 0, 0, 0, bytes32(0), bytes32(0));
        vm.prank(relayer); // the signed max cannot be raised either
        vm.expectRevert(bytes("bad buyer signature"));
        esc.createJobWithSig(buyer, provider, 1e6, T + 600, keccak256("f"), CAP_CPU, false, 60_000, 5, exp, sig, 60_000, 0, 0, 0, bytes32(0), bytes32(0));
        uint256 b0 = usdc.balanceOf(buyer);
        uint256 r0 = usdc.balanceOf(relayer);
        vm.expectEmit(true, true, false, true, address(esc));
        emit RelayFeePaid(buyer, relayer, 30_000);
        vm.prank(relayer);
        esc.createJobWithSig(buyer, provider, 1e6, T + 600, keccak256("f"), CAP_CPU, false, 50_000, 5, exp, sig, 30_000, 0, 0, 0, bytes32(0), bytes32(0));
        assertEq(usdc.balanceOf(relayer) - r0, 30_000, "relayer paid its fee in the same call");
        assertEq(b0 - usdc.balanceOf(buyer), 1e6 + 30_000, "buyer pays job + fee");
        assertEq(esc.owed(), 1e6, "the fee never sits in the escrow");
    }

    function test_batch_relay_fee_on_sessions() public {
        uint256 exp = T + 1 days;
        bytes32 th = esc.SESSION_REQUEST_TYPEHASH();
        bytes memory sig = _sig(buyerKey, _escDigest(keccak256(abi.encode(th, buyer, provider, uint256(2e6), uint256(3600), keccak256("s"), uint256(20_000), uint256(9), exp))));
        vm.prank(relayer);
        vm.expectRevert(bytes("relay fee above max"));
        esc.openSessionWithSig(buyer, provider, 2e6, 3600, keccak256("s"), 20_000, 9, exp, sig, 20_001, 0, 0, 0, bytes32(0), bytes32(0));
        uint256 r0 = usdc.balanceOf(relayer);
        vm.prank(relayer);
        uint256 sid = esc.openSessionWithSig(buyer, provider, 2e6, 3600, keccak256("s"), 20_000, 9, exp, sig, 20_000, 0, 0, 0, bytes32(0), bytes32(0));
        assertTrue(sid > 0, "session opened");
        assertEq(usdc.balanceOf(relayer) - r0, 20_000, "fee");
        assertEq(esc.owed(), 2e6, "hold owed, fee not");
    }

    // ================================================================== CO-4 + bounds
    function test_batch_settings_changes_emit_events() public {
        vm.startPrank(owner);
        vm.expectEmit(false, false, false, true, address(esc));
        emit WindowsSet(2 hours, 30 minutes, 2 days, 0);
        esc.setWindows(2 hours, 30 minutes, 2 days, 0);
        vm.expectEmit(false, false, false, true, address(esc));
        emit ChallengeParamsSet(2000, 20_000, 4000, 3, 2);
        esc.setChallengeParams(2000, 20_000, 4000, 3, 2);
        vm.expectEmit(false, false, false, true, address(esc));
        emit ArbiterSet(address(0xA4B));
        esc.setArbiter(address(0xA4B));
        vm.expectRevert(bytes("bounds")); // two verifier fees must fit in one appeal bond
        esc.setChallengeParams(2000, 20_000, 5001, 3, 2);
        vm.stopPrank();
    }

    // ================================================================== module isolation
    function test_batch_dispute_module_refuses_direct_calls() public {
        EscrowDisputes m = EscrowDisputes(esc.disputes());
        vm.expectRevert(bytes("delegatecall only"));
        m.challenge(1);
        vm.expectRevert(bytes("delegatecall only"));
        m.assignVerifier(1);
        vm.expectRevert(bytes("delegatecall only"));
        m.arbitrate(1, true);
    }

    // ================================================================== audit #11 accounting through disputes
    /// A repeat offender's extra slash flows in and out of the escrow: owed returns to 0 and balance == donations.
    function test_batch_owed_tracks_slashes_and_stays_solvent() public {
        _three();
        usdc.mint(address(0xD0), 7e6);
        vm.prank(address(0xD0));
        usdc.transfer(address(esc), 7e6); // stray donation: not owed, not sweepable
        for (uint256 i = 0; i < 2; i++) {
            (uint256 id,) = _garbageVerdict();
            id;
            assertEq(esc.owed(), 0, "settled: nothing owed");
        }
        assertEq(usdc.balanceOf(address(esc)), 7e6, "escrow holds only the donation");
    }
}
