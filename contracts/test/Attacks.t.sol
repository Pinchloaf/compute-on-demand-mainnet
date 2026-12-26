// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Adversarial tests (security review 2026-12). Each test runs a concrete attack and asserts the
// attacker does NOT profit. Messages starting with "EXPLOIT:" are what failed on the pre-fix code
// (bd91783); see docs/security-audit.md. Functions added by the fix (assignVerifier,
// claimSessionWithSig, setVerifierParams) are called with low-level calls so this file also
// compiles against the old contracts for the before/after proof.
import {Base} from "./Base.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC20} from "../src/IERC20.sol";
import {ProviderRegistry} from "../src/ProviderRegistry.sol";
import {Reputation} from "../src/Reputation.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

/// Buyer implemented as a contract: can make challenge() conditional on who gets picked.
contract AtkBuyer {
    JobEscrow public esc;

    constructor(JobEscrow e, MockUSDC u) {
        esc = e;
        u.approve(address(e), type(uint256).max);
    }

    function create(address p, uint256 amt, uint8 cap) external returns (uint256) {
        return esc.createJob(p, amt, block.timestamp + 600, bytes32(0), cap, false);
    }

    /// Challenge, then revert the whole tx unless our own Sybil is the verifier.
    function challengeIfVerifier(uint256 id, address want) external {
        esc.challenge(id);
        (, bytes memory d) = address(esc).staticcall(abi.encodeWithSignature("challenges(uint256)", id));
        require(abi.decode(d, (address)) == want, "not my sybil");
    }
}

/// ERC20 that calls back into the receiver (like ERC777 hooks) so receivers can try re-entry.
contract HookToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        _move(msg.sender, to, a);
        if (to.code.length > 0) Receiver(to).onTokens();
        return true;
    }

    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        require(allowance[f][msg.sender] >= a, "allowance");
        allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }

    function _move(address f, address to, uint256 a) private {
        require(balanceOf[f] >= a, "balance");
        balanceOf[f] -= a;
        balanceOf[to] += a;
    }
}

interface Receiver {
    function onTokens() external;
}

/// Re-enters whatever call it is armed with when it receives tokens; records whether it worked.
contract Reenterer is Receiver {
    address public target;
    bytes public data;
    uint256 public reentered; // successful re-entries
    uint256 public tried;

    function arm(address t, bytes calldata d) external {
        target = t;
        data = d;
    }

    function exec(address t, bytes calldata d) external returns (bytes memory r) {
        bool ok;
        (ok, r) = t.call(d);
        require(ok, "exec failed");
    }

    function onTokens() external {
        if (target == address(0)) return;
        address t = target;
        target = address(0); // one shot
        tried++;
        (bool ok,) = t.call(data);
        if (ok) reentered++;
    }
}

contract AttackTest is Base {
    address constant TIP = 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3;
    uint8 constant CAP_CPU = 3;
    uint8 constant CAP_HOST = 4;
    MockUSDC usdc;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    address owner = address(0xA11CE);
    uint256 buyerKey = 0xB0B;
    address buyer;
    address provider = address(0xC0DE);
    address relayer = address(0xF00);
    address honest = address(0x7E1); // honest staked verifier
    address sybil = address(0x5B1); // buyer-controlled verifier wallet
    uint256 T; // explicit clock (via_ir may cache block.timestamp across warps)

    function setUp() public {
        T = 1_700_000_000;
        vm.warp(T);
        vm.roll(100);
        buyer = vm.addr(buyerKey);
        usdc = new MockUSDC();
        reg = new ProviderRegistry(owner, IERC20(address(usdc)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        vm.startPrank(owner);
        reg.setParams(0, 7 days, address(esc)); // provider deposit optional
        rep.setWriter(address(esc));
        (bool ok,) = address(reg).call(abi.encodeWithSignature("setVerifierParams(uint256,uint256)", 5e6, 1 days));
        ok; // absent on the pre-fix contracts
        // One third-party verifier is enough here; the 2-verifier default (appealable disputes) is covered in AuditRegression.t.sol.
        (ok,) = address(esc).call(abi.encodeWithSignature("setDisputeParams(uint64,uint8)", uint64(1 hours), uint8(1)));
        vm.stopPrank();
        _reg(provider, hex"0024080112201234", 0xFF, 10e6);
        usdc.mint(buyer, 100e6);
        vm.prank(buyer);
        usdc.approve(address(esc), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers
    function _reg(address who, bytes memory pid, uint256 caps, uint256 stake) internal {
        usdc.mint(who, stake);
        vm.startPrank(who);
        usdc.approve(address(reg), stake);
        reg.register(pid, "", stake, caps);
        vm.stopPrank();
    }

    function _age() internal {
        T += 1 days + 1;
        vm.warp(T);
        vm.roll(block.number + 10);
    }

    function _job(uint256 amount, uint8 cap) internal returns (uint256 id) {
        vm.prank(buyer);
        id = esc.createJob(provider, amount, T + 600, keccak256("spec"), cap, false);
    }

    function _commit(uint256 id) internal {
        vm.prank(provider);
        esc.commitResult(id, keccak256("honest result"));
    }

    function _verifierOf(uint256 id) internal view returns (address v) {
        (, bytes memory d) = address(esc).staticcall(abi.encodeWithSignature("challenges(uint256)", id));
        v = abi.decode(d, (address));
    }

    /// New flow: challenge() only seeds; anyone calls assignVerifier() in a later block.
    function _assign(uint256 id) internal returns (address) {
        if (_verifierOf(id) == address(0)) {
            vm.roll(block.number + 1);
            (bool ok,) = address(esc).call(abi.encodeWithSignature("assignVerifier(uint256)", id));
            ok;
        }
        return _verifierOf(id);
    }

    function _status(uint256 id) internal view returns (EscrowBase.JobStatus st) {
        (,,,,,,, st,,) = esc.jobs(id);
    }

    function _sig(uint256 key, bytes32 digest) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _escDigest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", esc.DOMAIN_SEPARATOR(), structHash));
    }

    // ================================================================== disputes / free compute
    /// A buyer picks a capability class nobody holds -> no verifier -> automatic 50/50 -> half price.
    function test_attack_unheld_capBit_forces_5050_half_price() public {
        uint256 b0 = usdc.balanceOf(buyer);
        vm.prank(buyer);
        try esc.createJob(provider, 2e6, T + 600, keccak256("spec"), 200, false) returns (uint256 id) {
            _commit(id);
            vm.prank(buyer);
            try esc.challenge(id) {} catch {}
            _assign(id);
            if (_status(id) == EscrowBase.JobStatus.Committed) {
                vm.warp(T + 2 hours);
                esc.finalize(id);
            }
            assertTrue(b0 - usdc.balanceOf(buyer) >= 2e6, "EXPLOIT: buyer chose capBit 200 (held by nobody) and got 50% back on an honest job");
        } catch Error(string memory r) {
            assertTrue(keccak256(bytes(r)) == keccak256("provider lacks capability"), r);
        }
    }

    /// Buyer registers a fresh, unstaked Sybil with the job's capability: it is the only possible
    /// verifier, votes "provider wrong" -> buyer refunded, Sybil paid from the provider's stake.
    function test_attack_sybil_verifier_free_compute() public {
        _reg(sybil, hex"5b01", uint256(1) << CAP_CPU, 0);
        uint256 b0 = usdc.balanceOf(buyer) + usdc.balanceOf(sybil);
        uint256 id = _job(1e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        try esc.challenge(id) {
            address v = _assign(id);
            if (v == sybil) {
                vm.prank(sybil);
                esc.submitVerdict(id, false, keccak256("lie"));
            }
        } catch {}
        if (_status(id) == EscrowBase.JobStatus.Committed) {
            vm.warp(T + 2 hours);
            esc.finalize(id);
        }
        uint256 b1 = usdc.balanceOf(buyer) + usdc.balanceOf(sybil);
        assertTrue(b1 + 1e6 <= b0, "EXPLOIT: buyer + its fresh unstaked Sybil verifier got the compute free (and took the provider's stake)");
    }

    /// Buyer contract retries challenge() (reverting) until its own Sybil is the picked verifier.
    function test_attack_predictable_verifier_atomic_retry() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _reg(sybil, hex"5b01", uint256(1) << CAP_CPU, 10e6); // capital at stake, but never lost
        _age();
        AtkBuyer atk = new AtkBuyer(esc, usdc);
        usdc.mint(address(atk), 10e6);
        uint256 id = atk.create(provider, 1e6, CAP_CPU);
        _commit(id);
        bool won;
        for (uint256 i = 0; i < 40 && !won; i++) {
            vm.warp(T + 10 + i);
            vm.prevrandao(keccak256(abi.encode(i)));
            try atk.challengeIfVerifier(id, sybil) {
                won = true;
            } catch {}
        }
        assertTrue(!won, "EXPLOIT: buyer contract re-tried challenge() until its own Sybil was the verifier (predictable on-chain randomness)");
    }

    /// The verifier must earn the same whichever way it rules, or it is paid to say "provider wrong".
    function test_attack_verifier_paid_more_to_rule_provider_wrong() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _age();
        uint256 v0 = usdc.balanceOf(honest);
        uint256 a = _job(1e6, CAP_CPU);
        _commit(a);
        vm.prank(buyer);
        esc.challenge(a);
        assertTrue(_assign(a) == honest, "honest picked");
        vm.prank(honest);
        esc.submitVerdict(a, false, bytes32(0)); // provider wrong
        uint256 feeWrong = usdc.balanceOf(honest) - v0;
        uint256 b = _job(1e6, CAP_CPU);
        _commit(b);
        vm.prank(buyer);
        esc.challenge(b);
        _assign(b);
        vm.prank(honest);
        esc.submitVerdict(b, true, bytes32(0)); // provider right
        uint256 feeRight = usdc.balanceOf(honest) - v0 - feeWrong;
        assertTrue(feeWrong == feeRight, string.concat("EXPLOIT: verifier earns ", _u(feeWrong), " for 'provider wrong' but ", _u(feeRight), " for 'provider right'"));
    }

    /// Changing capabilities / stake after a challenge must not make a wallet eligible to verify it.
    function test_attack_verifier_steering_after_challenge() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _reg(sybil, hex"5b01", uint256(1) << 0, 10e6); // aged and staked, but not CPU
        _age();
        uint256 id = _job(1e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        esc.challenge(id);
        // Seed is known now; the attacker flips its Sybil to CPU before anyone assigns.
        vm.prank(sybil);
        reg.updatePeer(hex"5b01", "", uint256(1) << CAP_CPU);
        address v = _assign(id);
        assertTrue(v == honest || v == address(0), "EXPLOIT: Sybil became verifier by changing caps after the challenge");
    }

    /// No eligible verifier at all: the challenge is refused up front (no automatic 50/50 discount).
    function test_challenge_refused_when_no_eligible_verifier() public {
        uint256 id = _job(2e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        try esc.challenge(id) {
            _assign(id);
            assertTrue(_status(id) != EscrowBase.JobStatus.Resolved, "EXPLOIT: challenge with no possible verifier auto-split 50/50");
        } catch Error(string memory r) {
            // since the 2026-12-03 external review the job is already non-disputable at hire (no verifier then)
            assertTrue(keccak256(bytes(r)) == keccak256("no verifier available") || keccak256(bytes(r)) == keccak256("provider has no deposit: job not disputable"), r);
        }
    }

    /// Nobody assigns within 256 blocks (blockhash gone). Before C-05 (lane C) this paid the provider ("withdrawn");
    /// now the draw is re-seeded while the verify window is open, so the challenge stays open (see LaneCBatch1.t.sol).
    function test_unassigned_challenge_expired_seed_is_reseeded_not_paid() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _age();
        uint256 id = _job(1e6, CAP_CPU);
        _commit(id);
        uint256 p0 = usdc.balanceOf(provider);
        vm.prank(buyer);
        esc.challenge(id);
        vm.roll(block.number + 300);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("assignVerifier(uint256)", id));
        assertTrue(ok, "assignVerifier exists");
        assertTrue(_status(id) == EscrowBase.JobStatus.Challenged, "still challenged");
        assertEq(usdc.balanceOf(provider), p0, "provider not paid on an expired seed");
    }

    function test_verifier_timeout_not_spammable_while_assignment_pending() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _reg(address(0x7E2), hex"7e02", uint256(1) << CAP_CPU, 10e6);
        _age();
        uint256 id = _job(1e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        esc.challenge(id);
        vm.warp(T + 3 hours); // verifyDeadline is 0 while pending
        vm.expectRevert(bytes("not timed out"));
        esc.verifierTimeout(id);
    }

    // ================================================================== tip
    function test_attack_tip_rounds_to_zero_on_tiny_jobs() public {
        uint256[3] memory amts = [uint256(1), 49, 199];
        for (uint256 i = 0; i < 3; i++) {
            uint256 t0 = usdc.balanceOf(TIP);
            uint256 id = _job(amts[i], CAP_CPU);
            _commit(id);
            vm.prank(buyer);
            esc.release(id);
            assertTrue(usdc.balanceOf(TIP) > t0, string.concat("EXPLOIT: job of ", _u(amts[i]), " units paid no tip (rounded down to 0)"));
        }
    }

    function test_tip_bounds_unchanged() public {
        vm.startPrank(owner);
        vm.expectRevert(bytes("tip below floor"));
        esc.setTip(TIP, 49);
        vm.expectRevert(bytes("tip above cap"));
        esc.setTip(TIP, 1001);
        vm.stopPrank();
        assertEq(esc.MIN_TIP_BPS(), 50, "floor");
        assertEq(esc.MAX_TIP_BPS(), 1000, "cap");
        assertEq(esc.tipBps(), 200, "default 2%");
        assertTrue(esc.tipRecipient() == TIP, "tip address");
    }

    // ================================================================== reputation / owner powers
    /// Anyone can open 1-unit jobs to a competitor with a 1 s deadline and refund them.
    function test_attack_reputation_griefing_via_unaccepted_jobs() public {
        address griefer = address(0x6A1E);
        usdc.mint(griefer, 100);
        vm.startPrank(griefer);
        usdc.approve(address(esc), 100);
        for (uint256 i = 0; i < 5; i++) {
            uint256 id = esc.createJob(provider, 1, T + 1, bytes32(0), CAP_CPU, false);
            T += 2;
            vm.warp(T);
            esc.refund(id);
        }
        vm.stopPrank();
        (, uint64 failed,,) = rep.reps(provider);
        assertEq(failed, 0, "EXPLOIT: griefer recorded provider failures for jobs it never accepted");
    }

    function test_attack_owner_repoints_slasher_and_takes_stakes() public {
        vm.startPrank(owner);
        try reg.setParams(0, 7 days, owner) {
            reg.slash(provider, 10e6, owner);
        } catch {}
        vm.stopPrank();
        assertEq(usdc.balanceOf(owner), 0, "EXPLOIT: owner pointed the slasher at itself and took a provider's whole deposit");
    }

    function test_attack_owner_repoints_reputation_writer() public {
        vm.prank(owner);
        try rep.setWriter(owner) {
            vm.prank(owner);
            rep.record(provider, 2, 0);
        } catch {}
        (,, uint64 lost,) = rep.reps(provider);
        assertEq(lost, 0, "EXPLOIT: owner re-pointed the reputation writer and forged a lost dispute");
    }

    // ================================================================== sessions
    /// A provider with no ETH (gasless onboarding) could not claim: the buyer then took the hold back.
    function test_attack_gasless_provider_cannot_claim_session_free_hosting() public {
        uint256 pkey = 0xA9E17;
        address p = vm.addr(pkey);
        _reg(p, hex"a9e1", uint256(1) << CAP_HOST, 0);
        vm.prank(buyer);
        uint256 sid = esc.openSession(p, 1e6, 3600, keccak256("python:3.12-slim"));
        uint256 cum = 500000; // 50 minutes used
        bytes memory voucher = _sig(buyerKey, esc.voucherDigest(sid, cum));
        bytes memory psig = _sig(pkey, _escDigest(keccak256(abi.encode(keccak256("ClaimSession(uint256 id,uint256 cumulativeAmount)"), sid, cum))));
        vm.prank(relayer);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("claimSessionWithSig(uint256,uint256,bytes,bytes)", sid, cum, voucher, psig));
        if (!ok) {
            vm.warp(T + 3600 + 1 days + 1);
            esc.closeExpired(sid); // buyer gets everything back
        }
        assertEq(usdc.balanceOf(p), 490000, "EXPLOIT: provider without ETH could not claim; buyer recovered the whole hold (50 min of hosting free)");
    }

    function test_claimSessionWithSig_binds_provider_and_amount() public {
        uint256 pkey = 0xA9E17;
        address p = vm.addr(pkey);
        _reg(p, hex"a9e1", uint256(1) << CAP_HOST, 0);
        vm.prank(buyer);
        uint256 sid = esc.openSession(p, 1e6, 3600, bytes32(0));
        bytes memory voucher = _sig(buyerKey, esc.voucherDigest(sid, 900000));
        // The buyer (or anyone) cannot claim on the provider's behalf with a low amount.
        bytes memory forged = _sig(buyerKey, _escDigest(keccak256(abi.encode(keccak256("ClaimSession(uint256 id,uint256 cumulativeAmount)"), sid, 900000))));
        (bool ok,) = address(esc).call(abi.encodeWithSignature("claimSessionWithSig(uint256,uint256,bytes,bytes)", sid, 900000, voucher, forged));
        assertTrue(!ok, "claim signed by a non-provider must fail");
        bytes memory psig = _sig(pkey, _escDigest(keccak256(abi.encode(keccak256("ClaimSession(uint256 id,uint256 cumulativeAmount)"), sid, 900000))));
        (ok,) = address(esc).call(abi.encodeWithSignature("claimSessionWithSig(uint256,uint256,bytes,bytes)", sid, 100000, voucher, psig));
        assertTrue(!ok, "provider signature for 0.9 cannot be used with a different amount");
        (ok,) = address(esc).call(abi.encodeWithSignature("claimSessionWithSig(uint256,uint256,bytes,bytes)", sid, 900000, voucher, psig));
        assertTrue(ok, "relayed claim works");
        (ok,) = address(esc).call(abi.encodeWithSignature("claimSessionWithSig(uint256,uint256,bytes,bytes)", sid, 900000, voucher, psig));
        assertTrue(!ok, "replay fails");
    }

    function test_session_overclaim_stale_and_double_claim() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_HOST, 0);
        vm.prank(buyer);
        uint256 sid = esc.openSession(honest, 1e6, 600, bytes32(0));
        bytes memory big = _sig(buyerKey, esc.voucherDigest(sid, 50e6)); // voucher above the hold
        vm.prank(buyer);
        vm.expectRevert(bytes("not provider"));
        esc.claimSession(sid, 50e6, big); // buyer cannot claim with its own (early/low) voucher
        vm.prank(honest);
        esc.claimSession(sid, 50e6, big);
        assertEq(usdc.balanceOf(honest), 1e6 - 20000, "capped at the hold");
        vm.prank(honest);
        vm.expectRevert(bytes("not open"));
        esc.claimSession(sid, 50e6, big);
        vm.expectRevert(bytes("not expired"));
        esc.closeExpired(sid);
        // a voucher for session 1 is useless for session 2
        vm.prank(buyer);
        uint256 sid2 = esc.openSession(honest, 1e6, 600, bytes32(0));
        vm.prank(honest);
        vm.expectRevert(bytes("bad voucher"));
        esc.claimSession(sid2, 50e6, big);
    }

    // ================================================================== signatures
    function test_attack_cross_chain_replay_after_fork() public {
        uint256 deadline = T + 600;
        bytes32 sh = keccak256(abi.encode(esc.JOB_REQUEST_TYPEHASH(), buyer, provider, 1e6, deadline, bytes32(0), CAP_CPU, false, uint256(0), 0, deadline));
        bytes memory sig = _sig(buyerKey, _escDigest(sh)); // signed for chain 31337
        vm.chainId(999); // the same contract state on a forked chain
        vm.prank(relayer);
        try esc.createJobWithSig(buyer, provider, 1e6, deadline, bytes32(0), CAP_CPU, false, 0, 0, deadline, sig, 0, 0, 0, 0, 0, 0) {
            fail("EXPLOIT: a JobRequest signed for chain 31337 was accepted on fork chain 999 (cached domain separator)");
        } catch {}
    }

    function test_signature_replay_matrix() public {
        uint256 j1 = _job(1e6, CAP_CPU);
        uint256 j2 = _job(1e6, CAP_CPU);
        uint256 pk = 0xC0FFEE;
        address p2 = vm.addr(pk);
        _reg(p2, hex"c0ff", uint256(1) << CAP_CPU, 0);
        vm.prank(buyer);
        uint256 j3 = esc.createJob(p2, 1e6, T + 600, bytes32(0), CAP_CPU, false);
        bytes32 rh = keccak256("r");
        bytes memory c3 = _sig(pk, _escDigest(keccak256(abi.encode(esc.COMMIT_TYPEHASH(), j3, rh))));
        vm.expectRevert(bytes("not provider"));
        esc.commitResultWithSig(j1, rh, c3); // replay p2's commit for another job: wrong signer
        esc.commitResultWithSig(j3, rh, c3);
        vm.expectRevert(bytes("not funded"));
        esc.commitResultWithSig(j3, rh, c3); // replay
        // commit signed for another escrow deployment is rejected here
        JobEscrow other = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        bytes memory foreign = _sig(pk, keccak256(abi.encodePacked("\x19\x01", other.DOMAIN_SEPARATOR(), keccak256(abi.encode(esc.COMMIT_TYPEHASH(), j3, rh)))));
        vm.expectRevert(bytes("not provider"));
        esc.commitResultWithSig(j3, rh, foreign);
        // release signature for j3 cannot release j2
        _commit(j2);
        bytes memory r3 = _sig(buyerKey, _escDigest(keccak256(abi.encode(esc.RELEASE_TYPEHASH(), j3))));
        vm.expectRevert(bytes("not buyer"));
        esc.releaseWithSig(j2, r3);
        esc.releaseWithSig(j3, r3);
        vm.expectRevert(bytes("not committed"));
        esc.releaseWithSig(j3, r3);
        // malleable (high-s) signature rejected
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, _escDigest(keccak256(abi.encode(esc.RELEASE_TYPEHASH(), j2))));
        bytes32 hs = bytes32(0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141 - uint256(s));
        vm.expectRevert(bytes("malleable sig"));
        esc.releaseWithSig(j2, abi.encodePacked(r, hs, v == 27 ? uint8(28) : uint8(27)));
    }

    function test_registerWithSig_relayer_cannot_change_fields_or_replay() public {
        uint256 k = 0xF2E5;
        address w = vm.addr(k);
        bytes memory pid = hex"00240801";
        uint256 expiry = T + 600;
        bytes32 sh = keccak256(abi.encode(reg.REGISTER_TYPEHASH(), w, keccak256(pid), keccak256(bytes("cpu")), 0, uint256(1) << CAP_CPU, 0, expiry));
        bytes memory sig = _sig(k, keccak256(abi.encodePacked("\x19\x01", reg.DOMAIN_SEPARATOR(), sh)));
        vm.startPrank(relayer);
        vm.expectRevert(bytes("bad signature"));
        reg.registerWithSig(w, pid, "cpu", 0, 0xFF, expiry, sig); // relayer widens caps
        vm.expectRevert(bytes("bad signature"));
        reg.registerWithSig(w, hex"deadbeef", "cpu", 0, uint256(1) << CAP_CPU, expiry, sig); // other peer id
        vm.expectRevert(bytes("bad signature"));
        reg.registerWithSig(relayer, pid, "cpu", 0, uint256(1) << CAP_CPU, expiry, sig); // as itself
        reg.registerWithSig(w, pid, "cpu", 0, uint256(1) << CAP_CPU, expiry, sig);
        vm.expectRevert(bytes("bad signature"));
        reg.registerWithSig(w, pid, "cpu", 0, uint256(1) << CAP_CPU, expiry, sig); // replay
        vm.stopPrank();
        assertTrue(reg.walletForPeer(pid) == w, "bound to signer");
    }

    /// Someone copies the permit out of the mempool and submits it first: the job must still go through.
    function test_permit_frontrun_does_not_block_gasless_job() public {
        vm.prank(buyer);
        usdc.approve(address(esc), 0);
        uint256 deadline = T + 600;
        (uint8 pv, bytes32 pr, bytes32 ps) = vm.sign(buyerKey, keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), keccak256(abi.encode(usdc.PERMIT_TYPEHASH(), buyer, address(esc), 1e6, 0, deadline)))));
        bytes32 sh = keccak256(abi.encode(esc.JOB_REQUEST_TYPEHASH(), buyer, provider, 1e6, deadline, bytes32(0), CAP_CPU, false, uint256(0), 0, deadline));
        bytes memory sig = _sig(buyerKey, _escDigest(sh));
        vm.prank(address(0xBAD));
        usdc.permit(buyer, address(esc), 1e6, deadline, pv, pr, ps); // front-run
        vm.prank(relayer);
        uint256 id = esc.createJobWithSig(buyer, provider, 1e6, deadline, bytes32(0), CAP_CPU, false, 0, 0, deadline, sig, 0, 1e6, deadline, pv, pr, ps);
        assertTrue(id > 0, "job created despite the front-run permit");
        // the permit only lets the ESCROW pull, and only via a buyer-signed request
        vm.prank(address(0xBAD));
        vm.expectRevert(bytes("nonce used")); // the request's nonce is spent
        esc.createJobWithSig(buyer, provider, 1e6, deadline, bytes32(0), CAP_CPU, false, 0, 0, deadline, sig, 0, 0, 0, 0, 0, 0);
    }

    // ================================================================== double spend / ordering
    /// A provider buying from itself pays only the tip but farms "completed" reputation and fills.
    function test_attack_self_dealing_job_and_session() public {
        usdc.mint(provider, 10e6);
        vm.startPrank(provider);
        usdc.approve(address(esc), type(uint256).max);
        (bool okJob,) = address(esc).call(abi.encodeWithSignature("createJob(address,uint256,uint256,bytes32,uint8)", provider, 1e6, T + 600, keccak256("spec"), CAP_CPU));
        (bool okSess,) = address(esc).call(abi.encodeWithSignature("openSession(address,uint256,uint256,bytes32)", provider, 1e6, 600, bytes32(0)));
        vm.stopPrank();
        if (okJob) fail("EXPLOIT: provider opened an escrow job with itself (free reputation farming)");
        if (okSess) fail("EXPLOIT: provider opened a hosting session with itself");
    }

    function test_job_double_spend_and_free_compute_paths_blocked() public {
        uint256 id = _job(1e6, CAP_CPU);
        vm.prank(buyer);
        vm.expectRevert(bytes("deadline not passed"));
        esc.refund(id); // buyer cannot pull back before the deadline
        _commit(id);
        T += 601;
        vm.warp(T);
        vm.prank(buyer);
        vm.expectRevert(bytes("not refundable"));
        esc.refund(id); // got the result, then tries to refund after the deadline
        vm.prank(buyer);
        esc.release(id);
        vm.prank(buyer);
        vm.expectRevert(bytes("not committed"));
        esc.release(id);
        vm.expectRevert(bytes("not committed"));
        esc.finalize(id);
        vm.prank(buyer);
        vm.expectRevert(bytes("cannot challenge"));
        esc.challenge(id);
        // a stranger cannot commit, release or refund someone else's job
        uint256 id2 = _job(1e6, CAP_CPU);
        vm.prank(relayer);
        vm.expectRevert(bytes("not provider"));
        esc.commitResult(id2, keccak256("x"));
        _commit(id2);
        vm.prank(relayer);
        vm.expectRevert(bytes("not buyer"));
        esc.release(id2);
        vm.prank(relayer);
        vm.expectRevert(bytes("not buyer"));
        esc.challenge(id2);
        assertEq(usdc.balanceOf(address(esc)), 1e6, "escrow holds exactly the open job");
    }

    // ================================================================== reentrancy (hooked token)
    function test_reentrancy_blocked_everywhere() public {
        HookToken tk = new HookToken();
        ProviderRegistry r2 = new ProviderRegistry(owner, IERC20(address(tk)));
        Reputation rp2 = new Reputation(owner);
        JobEscrow e2 = new JobEscrow(owner, IERC20(address(tk)), r2, rp2, TIP, 200, address(0));
        vm.startPrank(owner);
        r2.setParams(0, 1 days, address(e2));
        rp2.setWriter(address(e2));
        vm.stopPrank();
        Reenterer prov = new Reenterer();
        Reenterer buy = new Reenterer();
        tk.mint(address(buy), 10e6);
        tk.mint(address(prov), 5e6);
        buy.exec(address(tk), abi.encodeCall(HookToken.approve, (address(e2), type(uint256).max)));
        prov.exec(address(tk), abi.encodeCall(HookToken.approve, (address(r2), type(uint256).max)));
        prov.exec(address(r2), abi.encodeCall(ProviderRegistry.register, (hex"0101", "", 5e6, uint256(0xFF))));
        // 1) provider re-enters finalize() while being paid by finalize()
        bytes memory idb = buy.exec(address(e2), abi.encodeCall(JobEscrow.createJob, (address(prov), 1e6, T + 600, bytes32(0), CAP_CPU, false)));
        uint256 id = abi.decode(idb, (uint256));
        prov.exec(address(e2), abi.encodeCall(JobEscrow.commitResult, (id, keccak256("r"))));
        vm.warp(T + 2 hours);
        prov.arm(address(e2), abi.encodeCall(JobEscrow.finalize, (id)));
        e2.finalize(id);
        // 2) buyer re-enters refund() while being refunded
        idb = buy.exec(address(e2), abi.encodeCall(JobEscrow.createJob, (address(prov), 1e6, T + 3 hours, bytes32(0), CAP_CPU, false)));
        uint256 id2 = abi.decode(idb, (uint256));
        vm.warp(T + 4 hours);
        buy.arm(address(e2), abi.encodeCall(JobEscrow.refund, (id2)));
        buy.exec(address(e2), abi.encodeCall(JobEscrow.refund, (id2)));
        // 3) provider re-enters claimSession() while being paid
        idb = buy.exec(address(e2), abi.encodeCall(JobEscrow.openSession, (address(prov), 1e6, 600, bytes32(0))));
        uint256 sid = abi.decode(idb, (uint256));
        // vouchers need an EOA buyer; use closeExpired re-entry by the buyer instead
        vm.warp(T + 4 hours + 600 + 1 days + 1);
        buy.arm(address(e2), abi.encodeCall(JobEscrow.closeExpired, (sid)));
        e2.closeExpired(sid);
        // 4) provider re-enters withdrawStake() while receiving its stake
        prov.exec(address(r2), abi.encodeCall(ProviderRegistry.requestUnstake, (5e6)));
        vm.warp(T + 10 days);
        prov.arm(address(r2), abi.encodeCall(ProviderRegistry.withdrawStake, ()));
        prov.exec(address(r2), abi.encodeCall(ProviderRegistry.withdrawStake, ()));
        assertEq(prov.reentered() + buy.reentered(), 0, "EXPLOIT: a re-entrant call succeeded");
        assertTrue(prov.tried() == 2 && buy.tried() == 2, "all four re-entry attempts were made");
        assertEq(tk.balanceOf(address(e2)), 0, "escrow empty, nothing paid twice");
        assertEq(tk.balanceOf(address(r2)), 0, "registry empty");
        assertEq(tk.balanceOf(address(prov)) + tk.balanceOf(address(buy)) + tk.balanceOf(TIP), 15e6, "conservation");
    }

    // ================================================================== solvency fuzz
    /// Any amount, any outcome: the escrow pays out exactly what came in (no drain, no stuck funds).
    function testFuzz_escrow_solvent(uint96 rawAmount, uint8 path) public {
        uint256 amount = uint256(rawAmount) % 1e12 + 1;
        vm.prank(owner);
        esc.setLimits(1e12, 1e12, 1e15); // fuzz beyond the launch limits
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _age();
        usdc.mint(buyer, amount * 10);
        uint256 total0 = usdc.balanceOf(buyer) + usdc.balanceOf(provider) + usdc.balanceOf(honest) + usdc.balanceOf(TIP) + reg.stakeOf(provider) + reg.stakeOf(honest);
        uint256 id = _job(amount, CAP_CPU);
        uint8 p = path % 6;
        if (p == 0) {
            vm.warp(T + 601);
            vm.prank(buyer);
            esc.refund(id);
        } else {
            _commit(id);
            if (p == 1) {
                vm.prank(buyer);
                esc.release(id);
            } else if (p == 2) {
                vm.warp(T + 2 hours);
                esc.finalize(id);
            } else if (!esc.disputable(id)) {
                vm.prank(buyer);
                vm.expectRevert(bytes("provider has no deposit: job not disputable"));
                esc.challenge(id);
                vm.warp(T + 2 hours);
                esc.finalize(id);
            } else {
                vm.prank(buyer);
                esc.challenge(id);
                address v = _assign(id);
                if (p == 3) {
                    vm.prank(v);
                    esc.submitVerdict(id, true, bytes32(0));
                } else if (p == 4) {
                    vm.prank(v);
                    esc.submitVerdict(id, false, bytes32(0));
                } else {
                    vm.warp(T + 3 hours);
                    esc.verifierTimeout(id); // -> reassign pending (only 1 eligible) or split
                    if (_status(id) == EscrowBase.JobStatus.Challenged) _assign(id);
                    if (_status(id) == EscrowBase.JobStatus.Challenged) {
                        vm.warp(T + 6 hours);
                        esc.verifierTimeout(id);
                    }
                }
            }
        }
        assertEq(usdc.balanceOf(address(esc)), 0, "escrow fully paid out");
        uint256 total1 = usdc.balanceOf(buyer) + usdc.balanceOf(provider) + usdc.balanceOf(honest) + usdc.balanceOf(TIP) + reg.stakeOf(provider) + reg.stakeOf(honest);
        assertEq(total1, total0, "value conserved");
    }

    function _u(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        bytes memory b;
        while (v > 0) {
            b = abi.encodePacked(bytes1(uint8(48 + (v % 10))), b);
            v /= 10;
        }
        return string(b);
    }

    // ================================================================== verifier pool stability (2026-12-03)
    /// After the challenge block is mined its hash (the seed) is public. A pool member used to be able to
    /// leave the pool (deactivate / unstake) before assignVerifier: swap-remove moved the LAST verifier into
    /// its slot and shrank the pool, changing which wallet sits at the sampled indices. Slots are now stable.
    function test_attack_pool_reshuffle_between_seed_and_draw() public {
        address a1 = address(0xA7701);
        address a2 = address(0xA7702);
        address h2 = address(0x7E2);
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        _reg(a1, hex"a701", uint256(1) << CAP_CPU, 10e6);
        _reg(a2, hex"a702", uint256(1) << CAP_CPU, 10e6);
        _reg(h2, hex"7e02", uint256(1) << CAP_CPU, 10e6);
        _age();
        uint256 id = _job(1e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        esc.challenge(id);
        uint256 n = reg.poolSize();
        address[] memory before = new address[](n);
        for (uint256 i = 0; i < n; i++) before[i] = reg.verifierPool(i);
        vm.roll(block.number + 1); // seed now known
        vm.prank(a1);
        reg.deactivate();
        vm.prank(a2);
        reg.requestUnstake(10e6);
        assertEq(reg.poolSize(), n, "EXPLOIT: pool shrank between seed and draw");
        for (uint256 i = 0; i < n; i++) {
            if (before[i] == a1 || before[i] == a2) continue;
            assertTrue(reg.verifierPool(i) == before[i], "EXPLOIT: a pool member moved another verifier's slot after seeing the seed");
        }
        vm.expectRevert(bytes("draw pending"));
        reg.prune(a1);
        address v = _assign(id);
        assertTrue(v == honest || v == h2, "drawn from the wallets still eligible");
        assertEq(esc.pendingDraws(), 0, "no draw pending");
        reg.prune(a1); // no draw pending: compaction allowed
        reg.prune(a2);
        assertEq(reg.poolSize(), n - 2, "two dead slots pruned");
        vm.expectRevert(bytes("not a dead slot"));
        reg.prune(honest);
        vm.prank(v);
        esc.submitVerdict(id, true, bytes32(0));
    }

    /// Leaving and re-joining keeps the slot but restarts the eligibility clock; a stale pending
    /// counter (nobody called assignVerifier) stops blocking prune 256 blocks after the last seed.
    function test_pool_rejoin_reuses_slot_and_stale_draw_unblocks_prune() public {
        _reg(honest, hex"7e01", uint256(1) << CAP_CPU, 10e6);
        address a1 = address(0xA7701);
        _reg(a1, hex"a701", uint256(1) << CAP_CPU, 10e6);
        _age();
        uint256 n = reg.poolSize();
        vm.prank(a1);
        reg.deactivate();
        assertEq(reg.verifierSince(a1), 0, "tombstoned");
        _reg(a1, hex"a701", uint256(1) << CAP_CPU, 0); // re-activate
        assertEq(reg.poolSize(), n, "same slot reused");
        assertTrue(!reg.isVerifierFor(a1, CAP_CPU, block.timestamp), "fresh clock: not eligible yet");
        vm.prank(a1);
        reg.deactivate();
        uint256 id = _job(1e6, CAP_CPU);
        _commit(id);
        vm.prank(buyer);
        esc.challenge(id);
        vm.expectRevert(bytes("draw pending"));
        reg.prune(a1);
        vm.roll(block.number + 300); // nobody drew: the seed can never be used now
        reg.prune(a1);
        assertEq(reg.poolSize(), n - 1, "pruned after the seed expired");
        _assign(id); // expired seed -> re-seeded (C-05), the challenge stays open
        assertTrue(_status(id) == EscrowBase.JobStatus.Challenged, "re-seeded, not withdrawn");
        assertEq(esc.pendingDraws(), 1, "fresh draw pending");
        vm.roll(block.number + 1);
        esc.assignVerifier(id);
        assertTrue(_verifierOf(id) == honest, "drawn from the fresh seed");
        assertEq(esc.pendingDraws(), 0, "no draw pending");
    }

    /// Fuzz: random joins / leaves / re-joins / prunes keep the pool a set, every live verifier in it,
    /// and pendingDraws in step with the challenges waiting for a draw.
    function testFuzz_pool_consistent(uint256 seed) public {
        address[6] memory ws = [address(0xD1), address(0xD2), address(0xD3), address(0xD4), address(0xD5), address(0xD6)];
        bool[6] memory registered;
        for (uint256 step = 0; step < 40; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 wi = r % 6;
            address w = ws[wi];
            uint256 op = (r >> 8) % 5;
            if (op == 0 || !registered[wi]) {
                _reg(w, abi.encodePacked(bytes2(0xd000), uint8(wi)), uint256(1) << CAP_CPU, registered[wi] ? 0 : 10e6);
                registered[wi] = true;
            } else if (op == 1) {
                vm.prank(w);
                reg.deactivate();
            } else if (op == 2) {
                vm.prank(w);
                reg.updatePeer(abi.encodePacked(bytes2(0xd000), uint8(wi)), "", (r >> 16) % 2 == 0 ? uint256(1) << CAP_CPU : 0xFF);
            } else if (op == 3) {
                try reg.prune(w) {} catch {}
            } else {
                vm.prank(w);
                try reg.requestUnstake(1e6) {} catch {}
            }
            uint256 n = reg.poolSize();
            for (uint256 i = 0; i < n; i++) {
                for (uint256 k = i + 1; k < n; k++) assertTrue(reg.verifierPool(i) != reg.verifierPool(k), "duplicate pool slot");
            }
            for (uint256 x = 0; x < 6; x++) {
                if (reg.verifierSince(ws[x]) == 0) continue;
                bool found;
                for (uint256 i = 0; i < n; i++) if (reg.verifierPool(i) == ws[x]) found = true;
                assertTrue(found, "live verifier missing from the pool");
            }
        }
        assertEq(esc.pendingDraws(), 0, "no draw pending");
    }
}
