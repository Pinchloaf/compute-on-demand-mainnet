// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Lane C (fix plan 2026-12-12), batch 2, C-16: L2 sequencer downtime must not flip in-flight outcomes. A Chainlink-style
// L2 Sequencer Uptime Feed (answer 0 up / 1 down, startedAt = last status change) is read by the escrow and appeals:
// while the sequencer is down or came back less than SEQUENCER_GRACE (1 h) ago, expiry actions (finalize, refund,
// verifierTimeout, release, appeal lapse) revert, and windows that closed during the outage (challenge, commit, verdict,
// appeal, claim) still accept calls. setSequencerFeed is called with low-level calls so the file runs on 337a20a (red).
import {ContractBatchTest} from "./ContractBatch.t.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

contract MockSeqFeed {
    int256 public answer;
    uint256 public startedAt = 1; // up since forever
    function set(int256 a, uint256 at) external {
        answer = a;
        startedAt = at;
    }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, startedAt, block.timestamp, 1);
    }
}

contract BrokenFeed {
    function latestRoundData() external pure returns (uint80, int256, uint256, uint256, uint80) {
        revert("feed broken");
    }
}

contract LaneCSequencerTest is ContractBatchTest {
    MockSeqFeed feed;

    function _feedOn() internal {
        feed = new MockSeqFeed();
        vm.prank(owner);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("setSequencerFeed(address)", address(feed)));
        ok; // absent before the fix
    }

    function _down(uint256 at) internal {
        feed.set(1, at);
    }

    function _up(uint256 at) internal {
        feed.set(0, at);
    }

    function _to(uint256 t) internal {
        T = t;
        vm.warp(t);
    }

    function _committed(uint256 amount, bytes32 res) internal returns (uint256 id, uint256 c) {
        id = _job(amount, CAP_CPU);
        vm.prank(provider);
        esc.commitResult(id, res);
        c = T;
    }

    /// The dispute window (1 h) closes during a 50-minute outage; once the sequencer is back, the buyer can still
    /// challenge inside the grace. 337a20a: "cannot challenge" (the buyer lost its window to the outage).
    function test_C16_challenge_window_closing_during_outage_is_still_open_in_grace() public {
        _three();
        _feedOn();
        (uint256 id, uint256 c) = _committed(20e6, keccak256("garbage"));
        _down(c + 30 minutes);
        _up(c + 80 minutes);
        _to(c + 85 minutes);
        vm.prank(buyer);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("challenge(uint256)", id));
        assertTrue(ok, "C-16: challenge refused although its window closed during the outage");
        assertTrue(_status(id) == EscrowBase.JobStatus.Challenged, "challenged");
    }

    /// finalize / refund / verifierTimeout revert during the outage and the grace after it, then work again.
    function test_C16_expiry_actions_blocked_during_outage_and_grace() public {
        _three();
        _feedOn();
        (uint256 id, uint256 c) = _committed(20e6, keccak256("honest result"));
        _down(c + 30 minutes);
        _to(c + 61 minutes);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("finalize(uint256)", id));
        assertTrue(!ok, "C-16: finalize went through while the sequencer was down");
        _up(c + 90 minutes);
        _to(c + 120 minutes);
        vm.expectRevert(bytes("sequencer grace"));
        esc.finalize(id);
        _to(c + 90 minutes + 1 hours + 1);
        esc.finalize(id);
        assertTrue(_status(id) == EscrowBase.JobStatus.Paid, "finalized after the grace");

        // refund of an uncommitted job and verifierTimeout of a silent verifier: same rule
        uint256 id2 = _job(1e6, CAP_CPU); // deadline T + 600
        (uint256 id3,) = _committed(20e6, keccak256("garbage"));
        vm.prank(buyer);
        esc.challenge(id3);
        address v = _assign(id3);
        assertTrue(v != address(0), "drawn");
        _down(T + 1);
        _to(T + 1 hours + 10 minutes); // id2 deadline and id3 verify deadline pass during the outage
        vm.expectRevert(bytes("sequencer grace"));
        esc.refund(id2);
        vm.expectRevert(bytes("sequencer grace"));
        esc.verifierTimeout(id3);
        // the provider can still release the buyer early (refund by the provider is never blocked)
        vm.prank(provider);
        esc.refund(id2);
        // the silent verifier can still answer: its deadline passed during the outage
        vm.prank(v);
        esc.submitVerdict(id3, false, bytes32(0));
        assertTrue(_status(id3) == EscrowBase.JobStatus.Resolved, "late verdict accepted");
    }

    /// No outage (feed up for longer than the grace): windows behave exactly as before.
    function test_C16_no_effect_when_up_longer_than_grace() public {
        _three();
        _feedOn();
        (uint256 id, uint256 c) = _committed(20e6, keccak256("honest result"));
        _up(c - 2 hours);
        _to(c + 1 hours + 1);
        vm.expectRevert(bytes("cannot challenge"));
        vm.prank(buyer);
        esc.challenge(id);
        esc.finalize(id);
        assertTrue(_status(id) == EscrowBase.JobStatus.Paid, "paid");
    }

    /// Appeals: an appeal window that closes during an outage is still open in the grace; release() and the appeal
    /// lapse (verifierTimeout) wait for the grace to end.
    function test_C16_appeal_window_and_lapse_follow_the_feed() public {
        _three();
        _feedOn();
        (uint256 id,) = _garbageVerdict();
        uint256 v0 = T;
        _down(v0 + 40 minutes);
        _up(v0 + 70 minutes);
        _to(v0 + 75 minutes);
        (bool ok,) = address(appeals).call(abi.encodeWithSignature("release(uint256)", id));
        assertTrue(!ok, "C-16: cover released during the grace");
        usdc.mint(provider, 2e6);
        vm.startPrank(provider);
        usdc.approve(address(appeals), 2e6);
        (ok,) = address(appeals).call(abi.encodeWithSignature("appeal(uint256)", id));
        vm.stopPrank();
        assertTrue(ok, "C-16: appeal refused although its window closed during the outage");
        address second = _drawAppeal(id);
        _down(T + 1);
        _to(T + 1 hours + 5 minutes);
        vm.expectRevert(bytes("sequencer grace"));
        appeals.verifierTimeout(id);
        vm.prank(second);
        appeals.submitVerdict(id, false, bytes32(0)); // late but inside the outage: accepted
        (uint8 state,,,,,,,,,,,) = appeals.rounds(id);
        assertTrue(state == 2, "appeal closed by the late verdict");
    }

    /// Only the owner sets the feed; address(0) disables the check; a broken feed never freezes funds.
    function test_C16_feed_admin_and_failsafe() public {
        _three();
        feed = new MockSeqFeed();
        vm.prank(sybil);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("setSequencerFeed(address)", address(feed)));
        assertTrue(!ok, "only the owner");
        address broken = address(new BrokenFeed());
        vm.prank(owner);
        (ok,) = address(esc).call(abi.encodeWithSignature("setSequencerFeed(address)", broken));
        assertTrue(ok, "C-16: no setSequencerFeed");
        (uint256 id, uint256 c) = _committed(20e6, keccak256("honest result"));
        _to(c + 1 hours + 1);
        esc.finalize(id); // broken feed: treated as up
        vm.prank(owner);
        (ok,) = address(esc).call(abi.encodeWithSignature("setSequencerFeed(address)", address(feed)));
        _down(T);
        (uint256 id2, uint256 c2) = _committed(20e6, keccak256("honest result"));
        _to(c2 + 1 hours + 1);
        vm.expectRevert(bytes("sequencer grace"));
        esc.finalize(id2);
        vm.prank(owner);
        (ok,) = address(esc).call(abi.encodeWithSignature("setSequencerFeed(address)", address(0)));
        esc.finalize(id2); // disabled
        assertTrue(_status(id2) == EscrowBase.JobStatus.Paid, "paid with the check disabled");
    }

    /// Sessions: a claim window that closes during an outage is still claimable in the grace; closeExpired waits.
    function test_C16_session_claim_window_follows_the_feed() public {
        _feedOn();
        address p = honest;
        _reg(p, hex"a9e1", uint256(1) << CAP_HOST, 0);
        vm.prank(buyer);
        uint256 sid = esc.openSession(p, 1e6, 3600, bytes32(0));
        bytes memory voucher = _sig(buyerKey, esc.voucherDigest(sid, 500000));
        uint256 end = T + 3600 + 1 days; // expiresAt + claim window
        _down(end - 20 minutes);
        _up(end + 30 minutes);
        _to(end + 40 minutes);
        (bool ok,) = address(esc).call(abi.encodeWithSignature("closeExpired(uint256)", sid));
        assertTrue(!ok, "C-16: buyer took the whole hold back during the grace");
        vm.prank(p);
        esc.claimSession(sid, 500000, voucher);
        assertEq(usdc.balanceOf(p), 490000, "provider paid for the hosting it delivered");
    }
}
