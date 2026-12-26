// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Launch-readiness stateful fuzz (2026-12-06): random sequences of jobs, commits, releases, finalizes, refunds,
// challenges / draws / verdicts / timeouts, hosting sessions (vouchers, early close, expiry), pause toggles and
// time jumps across 2 buyers and 3 staked providers (who are also each other's verifiers). Invariants:
//   I1 solvency     escrow USDC >= every open obligation (open job amounts + open bonds + open session holds)
//   I2 no stuck     escrow USDC == open obligations exactly (nothing is left behind when everything ends)
//   I3 final        a job / session that ended never changes state again (no double pay / double refund)
//   I4 liveness     an expired Funded job can always be refunded, an expired session closed and a committed job
//                   past its dispute window finalized - also while the escrow is paused
// Test-only file: no contract is changed.
import {Base} from "./Base.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC20} from "../src/IERC20.sol";
import {ProviderRegistry} from "../src/ProviderRegistry.sol";
import {Reputation} from "../src/Reputation.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

interface VmX {
    function warp(uint256) external;
    function roll(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
}

contract Handler {
    VmX internal constant vm = VmX(address(uint160(uint256(keccak256("hevm cheat code")))));
    JobEscrow public esc;
    MockUSDC public usdc;
    ProviderRegistry public reg;
    address public owner;
    uint256[2] internal bKey = [uint256(0xB1), uint256(0xB2)];
    address[2] public buyers;
    address[3] public provs;
    uint256 public nJobs; // ids 1..nJobs
    uint256 public nSessions; // ids 1..nSessions
    mapping(uint256 => uint8) public finalJob; // terminal status seen
    mapping(uint256 => bool) public finalSession;
    uint256 public livenessFailures;
    string public lastLivenessFailure;
    uint256 public calls;

    constructor(JobEscrow e, MockUSDC u, ProviderRegistry r, address o, address[3] memory p) {
        (esc, usdc, reg, owner, provs) = (e, u, r, o, p);
        for (uint256 i; i < 2; i++) {
            buyers[i] = vm.addr(bKey[i]);
            usdc.mint(buyers[i], 1e12);
            vm.prank(buyers[i]);
            usdc.approve(address(e), type(uint256).max);
        }
    }

    function _status(uint256 id) internal view returns (uint8 st) {
        (,,,,,,, EscrowBase.JobStatus s,,) = esc.jobs(id);
        st = uint8(s);
    }

    function _job(uint256 id) internal view returns (address b, address p, uint64 deadline, uint64 committedAt) {
        (b, p,, deadline, committedAt,,,,,) = esc.jobs(id);
    }

    function _note() internal {
        calls++;
        for (uint256 id = 1; id <= nJobs; id++) {
            uint8 s = _status(id);
            if (s >= 4 && finalJob[id] == 0) finalJob[id] = s;
        }
        for (uint256 id = 1; id <= nSessions; id++) {
            (,,,,, EscrowBase.SessionStatus st,) = esc.sessions(id);
            if (st == EscrowBase.SessionStatus.Closed) finalSession[id] = true;
        }
    }

    function createJob(uint256 bi, uint256 pi, uint256 amt, uint256 dl, uint8 cap) external {
        address b = buyers[bi % 2];
        uint256 amount = amt % 50e6 + 1;
        vm.prank(b);
        try esc.createJob(provs[pi % 3], amount, block.timestamp + 60 + (dl % 7200), keccak256(abi.encode(amt)), uint8(cap % 4), false) returns (uint256 id) {
            if (id > nJobs) nJobs = id;
        } catch {}
        _note();
    }

    function commit(uint256 seed) external {
        if (nJobs == 0) return;
        uint256 id = seed % nJobs + 1;
        (, address p,,) = _job(id);
        vm.prank(p);
        try esc.commitResult(id, keccak256(abi.encode(seed | 1))) {} catch {}
        _note();
    }

    function release(uint256 seed) external {
        if (nJobs == 0) return;
        uint256 id = seed % nJobs + 1;
        (address b,,,) = _job(id);
        vm.prank(b);
        try esc.release(id) {} catch {}
        _note();
    }

    function challenge(uint256 seed) external {
        if (nJobs == 0) return;
        uint256 id = seed % nJobs + 1;
        (address b,,,) = _job(id);
        vm.prank(b);
        try esc.challenge(id) {} catch {}
        _note();
    }

    function assign(uint256 seed) external {
        if (nJobs == 0) return;
        vm.roll(block.number + 1);
        try esc.assignVerifier(seed % nJobs + 1) {} catch {}
        _note();
    }

    function verdict(uint256 seed, bool providerCorrect) external {
        if (nJobs == 0) return;
        uint256 id = seed % nJobs + 1;
        (address v,,,,,,,) = esc.challenges(id);
        if (v == address(0)) return;
        vm.prank(v);
        try esc.submitVerdict(id, providerCorrect, bytes32(0)) {} catch {}
        _note();
    }

    function timeoutVerifier(uint256 seed) external {
        if (nJobs == 0) return;
        try esc.verifierTimeout(seed % nJobs + 1) {} catch {}
        _note();
    }

    function openSession(uint256 bi, uint256 pi, uint256 hold, uint256 secs) external {
        vm.prank(buyers[bi % 2]);
        try esc.openSession(provs[pi % 3], hold % 20e6 + 1, 60 + (secs % 7200), bytes32(hold)) returns (uint256 id) {
            if (id > nSessions) nSessions = id;
        } catch {}
        _note();
    }

    function claimSession(uint256 seed, uint256 cum) external {
        if (nSessions == 0) return;
        uint256 id = seed % nSessions + 1;
        (address b, address p, uint128 hold,,,,) = esc.sessions(id);
        uint256 key = b == buyers[0] ? bKey[0] : bKey[1];
        uint256 c = cum % (uint256(hold) * 2 + 1); // also over-claims (capped at the hold by the contract)
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, esc.voucherDigest(id, c));
        vm.prank(p);
        try esc.claimSession(id, c, abi.encodePacked(r, s, v)) {} catch {}
        _note();
    }

    function requestClose(uint256 seed) external {
        if (nSessions == 0) return;
        uint256 id = seed % nSessions + 1;
        (address b,,,,,,) = esc.sessions(id);
        vm.prank(b);
        try esc.requestClose(id) {} catch {}
        _note();
    }

    function togglePause(bool p) external {
        vm.prank(owner);
        esc.setPaused(p);
        _note();
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + secs % 3 days);
        vm.roll(block.number + 1 + secs % 50);
        _note();
    }

    /// I4: whatever is overdue can always be ended by anyone.
    function settleOverdue(uint256 seed) external {
        address anyone = address(uint160(0xA11CE + seed % 7));
        for (uint256 id = 1; id <= nJobs; id++) {
            uint8 s = _status(id);
            (,, uint64 deadline, uint64 committedAt) = _job(id);
            if (s == 1 && block.timestamp > deadline) {
                vm.prank(anyone);
                try esc.refund(id) {} catch Error(string memory why) { livenessFailures++; lastLivenessFailure = string.concat("refund: ", why); }
            } else if (s == 2) {
                uint64 dw = _disputeWindow(id);
                if (block.timestamp > uint256(committedAt) + dw) {
                    vm.prank(anyone);
                    try esc.finalize(id) {} catch Error(string memory why) { livenessFailures++; lastLivenessFailure = string.concat("finalize: ", why); }
                }
            }
        }
        for (uint256 id = 1; id <= nSessions; id++) {
            (,,, uint64 exp,, EscrowBase.SessionStatus st,) = esc.sessions(id);
            if (st == EscrowBase.SessionStatus.Open && block.timestamp > uint256(exp) + esc.sessionClaimWindow(id)) {
                vm.prank(anyone);
                try esc.closeExpired(id) {} catch Error(string memory why) { livenessFailures++; lastLivenessFailure = string.concat("closeExpired: ", why); }
            }
        }
        _note();
    }

    function _disputeWindow(uint256 id) internal view returns (uint64 dw) {
        (dw,,,,) = esc.terms(id);
    }

    /// Everything the escrow still owes.
    function obligations() public view returns (uint256 sum) {
        for (uint256 id = 1; id <= nJobs; id++) {
            (,, uint128 amount,,,,, EscrowBase.JobStatus s,,) = esc.jobs(id);
            if (s == EscrowBase.JobStatus.Funded || s == EscrowBase.JobStatus.Committed) sum += amount;
            else if (s == EscrowBase.JobStatus.Challenged) {
                (,,, uint128 bond,,,,) = esc.challenges(id);
                sum += uint256(amount) + bond;
            }
        }
        for (uint256 id = 1; id <= nSessions; id++) {
            (,, uint128 hold,,, EscrowBase.SessionStatus st,) = esc.sessions(id);
            if (st == EscrowBase.SessionStatus.Open) sum += hold;
        }
    }

    function finalStillFinal() external view returns (bool) {
        for (uint256 id = 1; id <= nJobs; id++) if (finalJob[id] != 0 && _status(id) != finalJob[id]) return false;
        for (uint256 id = 1; id <= nSessions; id++) {
            (,,,,, EscrowBase.SessionStatus st,) = esc.sessions(id);
            if (finalSession[id] && st != EscrowBase.SessionStatus.Closed) return false;
        }
        return true;
    }
}

contract LaunchInvariantsTest is Base {
    MockUSDC usdc;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    Handler h;
    address owner = address(0x0E);
    address constant TIP = 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3;

    function setUp() public {
        vm.warp(1_700_000_000);
        vm.roll(100);
        usdc = new MockUSDC();
        reg = new ProviderRegistry(owner, IERC20(address(usdc)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        vm.startPrank(owner);
        reg.setParams(0, 7 days, address(esc));
        rep.setWriter(address(esc));
        reg.setVerifierParams(1e6, 1 days);
        esc.setDisputeParams(1 hours, 1);
        esc.setProviderDisputeStake(5e5);
        vm.stopPrank();
        address[3] memory p = [address(0xA1), address(0xA2), address(0xA3)];
        for (uint256 i; i < 3; i++) {
            usdc.mint(p[i], 40e6);
            vm.startPrank(p[i]);
            usdc.approve(address(reg), 40e6);
            reg.register(abi.encodePacked(bytes6(0x002408011220), bytes2(uint16(i + 1))), "", 40e6, 0xFF);
            vm.stopPrank();
        }
        vm.warp(block.timestamp + 1 days + 1); // verifiers old enough
        vm.roll(block.number + 10);
        h = new Handler(esc, usdc, reg, owner, p);
    }

    /// The handler reaches every terminal state (so the invariants are not vacuous).
    function test_handler_reaches_all_outcomes() public {
        uint256 x = 12345;
        for (uint256 i; i < 700; i++) {
            x = uint256(keccak256(abi.encode(x, i)));
            uint256 op = x % 12;
            if (op == 0) h.createJob(x >> 8, x >> 16, x >> 24, x >> 32, uint8(x >> 40));
            else if (op == 1) h.commit(x >> 8);
            else if (op == 2) h.release(x >> 8);
            else if (op == 3) h.challenge(x >> 8);
            else if (op == 4) h.assign(x >> 8);
            else if (op == 5) h.verdict(x >> 8, (x >> 9) & 1 == 1);
            else if (op == 6) h.timeoutVerifier(x >> 8);
            else if (op == 7) h.openSession(x >> 8, x >> 16, x >> 24, x >> 32);
            else if (op == 8) h.claimSession(x >> 8, x >> 16);
            else if (op == 9) h.requestClose(x >> 8);
            else if (op == 10) h.warp((x >> 8) % 4000);
            else h.settleOverdue(x >> 8);
            if (i % 97 == 0) h.togglePause(((x >> 3) & 1) == 1);
        }
        h.togglePause(true);
        h.warp(3 days - 1);
        h.settleOverdue(1);
        uint256[7] memory n;
        for (uint256 id = 1; id <= h.nJobs(); id++) {
            (,,,,,,, EscrowBase.JobStatus s,,) = esc.jobs(id);
            n[uint8(s)]++;
        }
        assertTrue(n[4] > 0 && n[5] > 0 && n[6] > 0, string.concat("paid/refunded/resolved reached: ", _u(n[4]), "/", _u(n[5]), "/", _u(n[6])));
        assertTrue(h.nSessions() > 0, "sessions opened");
        assertEq(h.livenessFailures(), 0, string.concat("liveness while paused: ", h.lastLivenessFailure()));
        assertEq(usdc.balanceOf(address(esc)), h.obligations(), "exact accounting");
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(h);
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_I1_solvent() public view {
        uint256 bal = usdc.balanceOf(address(esc));
        uint256 owe = h.obligations();
        assertTrue(bal >= owe, string.concat("INSOLVENT escrow ", _u(bal), " < owed ", _u(owe)));
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_I2_no_stuck_funds() public view {
        assertEq(usdc.balanceOf(address(esc)), h.obligations(), "escrow holds exactly what it owes");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    /// I5 (contract batch, audit #11): the escrow's own ledger (owed, what the launch cap counts) equals what it owes.
    function invariant_I5_owed_matches_obligations() public view {
        assertEq(esc.owed(), h.obligations(), "owed == obligations");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_I3_final_states_final() public view {
        assertTrue(h.finalStillFinal(), "an ended job/session changed state");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 60
    function invariant_I4_overdue_always_settles() public view {
        assertEq(h.livenessFailures(), 0, string.concat("liveness: ", h.lastLivenessFailure()));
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
}
