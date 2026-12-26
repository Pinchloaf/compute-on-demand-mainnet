// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Launch-readiness token-integration checks (Trail of Bits token checklist, weird-erc20): USDC is blocklistable and
// pausable. Report-only PoCs (contracts are audit-gated). PASS = the described behaviour is what the contracts do.
import {Base} from "./Base.sol";
import {IERC20} from "../src/IERC20.sol";
import {ProviderRegistry} from "../src/ProviderRegistry.sol";
import {Reputation} from "../src/Reputation.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EscrowBase} from "../src/EscrowBase.sol";

/// USDC-like token: owner blocklist + global pause (transfers to/from a blocklisted address revert).
contract BlockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public isBlacklisted;
    bool public paused;
    uint256 public totalSupply;
    uint8 public constant decimals = 6;

    function mint(address to, uint256 a) external { balanceOf[to] += a; totalSupply += a; }
    function blacklist(address a, bool b) external { isBlacklisted[a] = b; }
    function pause(bool p) external { paused = p; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { _move(msg.sender, to, a); return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        require(allowance[f][msg.sender] >= a, "allowance");
        allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }
    function _move(address f, address to, uint256 a) private {
        require(!paused, "Pausable: paused");
        require(!isBlacklisted[f] && !isBlacklisted[to] && !isBlacklisted[msg.sender], "Blacklistable: account is blacklisted");
        require(balanceOf[f] >= a, "balance");
        balanceOf[f] -= a;
        balanceOf[to] += a;
    }
}

contract LaunchTokenRisksTest is Base {
    BlockToken tk;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    address owner = address(0x0E);
    address buyer = address(0xB0);
    address prov = address(0xA1);
    address tipTo = address(0x7171);

    function setUp() public {
        vm.warp(1_700_000_000);
        tk = new BlockToken();
        reg = new ProviderRegistry(owner, IERC20(address(tk)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(tk)), reg, rep, tipTo, 200, address(0));
        vm.startPrank(owner);
        reg.setParams(0, 7 days, address(esc));
        rep.setWriter(address(esc));
        vm.stopPrank();
        vm.prank(prov);
        reg.register(hex"00240801122077", "", 0, 0xFF);
        tk.mint(buyer, 100_000e6);
        vm.prank(buyer);
        tk.approve(address(esc), type(uint256).max);
    }

    function _committedJob(uint256 amt) internal returns (uint256 id) {
        vm.prank(buyer);
        id = esc.createJob(prov, amt, block.timestamp + 600, bytes32(0), 0, false);
        vm.prank(prov);
        esc.commitResult(id, keccak256("r"));
    }

    /// CO-3a FIXED (contract batch 2026-12-12, pull payments): a provider blocklisted after committing no longer strands
    /// the job. release settles; the provider's net is credited and withdrawable once it is unlisted.
    function test_CO3a_blocklisted_provider_is_credited_settlement_continues() public {
        uint256 id = _committedJob(10e6);
        tk.blacklist(prov, true);
        vm.prank(buyer);
        esc.release(id);
        (,,,,,,, EscrowBase.JobStatus st,,) = esc.jobs(id);
        assertTrue(st == EscrowBase.JobStatus.Paid, "settled");
        uint256 net = 10e6 - esc.tipOf(10e6, 200);
        assertEq(esc.credits(prov), net, "provider net credited");
        assertEq(esc.owed(), net, "still owed");
        vm.expectRevert(bytes("transfer failed"));
        esc.withdrawCredit(prov); // still blocklisted: nothing moves (never redirected elsewhere)
        tk.blacklist(prov, false);
        esc.withdrawCredit(prov); // anyone may push it, only to the payee
        assertEq(tk.balanceOf(prov), net, "paid after unlisting");
        assertEq(esc.credits(prov), 0, "credit cleared");
        assertEq(esc.owed(), 0, "nothing owed");
        assertEq(tk.balanceOf(address(esc)), 0, "escrow empty");
    }

    /// CO-3b FIXED: a blocklisted tip recipient no longer blocks payouts; the tip is credited.
    function test_CO3b_blocklisted_tip_recipient_does_not_block_payouts() public {
        uint256 id = _committedJob(10e6);
        tk.blacklist(tipTo, true);
        vm.prank(buyer);
        esc.release(id);
        uint256 tip = esc.tipOf(10e6, 200);
        assertEq(tk.balanceOf(prov), 10e6 - tip, "provider paid");
        assertEq(esc.credits(tipTo), tip, "tip credited");
        uint256 id2 = _committedJob(5e6); // unrelated job settles too
        vm.prank(buyer);
        esc.release(id2);
        assertEq(esc.credits(tipTo), tip + esc.tipOf(5e6, 200), "second tip credited");
        assertEq(esc.owed(), esc.credits(tipTo), "only the credited tips are owed");
    }

    /// CO-3c FIXED: a blocklisted buyer's refund is credited (the job ends); paid once unlisted.
    function test_CO3c_blocklisted_buyer_refund_credited() public {
        vm.prank(buyer);
        uint256 id = esc.createJob(prov, 5e6, block.timestamp + 600, bytes32(0), 0, false);
        tk.blacklist(buyer, true);
        vm.warp(block.timestamp + 601);
        esc.refund(id);
        assertEq(esc.credits(buyer), 5e6, "refund credited");
        tk.blacklist(buyer, false);
        esc.withdrawCredit(buyer);
        assertEq(tk.balanceOf(address(esc)), 0, "refunded once unlisted");
    }

    /// USDC paused: settlement no longer reverts; payouts are credited and withdrawn after unpause.
    function test_usdc_pause_credits_then_withdraws() public {
        uint256 id = _committedJob(1e6);
        tk.pause(true);
        vm.prank(buyer);
        esc.release(id);
        uint256 tip = esc.tipOf(1e6, 200);
        assertEq(esc.credits(prov) + esc.credits(tipTo), 1e6, "everything credited while paused");
        vm.expectRevert(bytes("transfer failed"));
        esc.withdrawCredit(prov);
        tk.pause(false);
        esc.withdrawCredit(prov);
        esc.withdrawCredit(tipTo);
        assertEq(tk.balanceOf(tipTo), tip, "tip paid");
        assertEq(tk.balanceOf(address(esc)), 0, "settled after unpause");
        vm.expectRevert(bytes("no credit"));
        esc.withdrawCredit(prov);
    }

    /// CO-2 FIXED (audit #11): the launch cap counts USDC the escrow owes, not balanceOf. A donation of the whole cap
    /// blocks nothing, stays in the escrow (no sweep), and owed tracks only real obligations.
    function test_CO2_donation_does_not_fill_launch_cap() public {
        uint256 cap = esc.maxEscrowBalance();
        tk.mint(address(0xBAD), cap);
        vm.prank(address(0xBAD));
        tk.transfer(address(esc), cap); // donation, no job
        vm.prank(buyer);
        uint256 id = esc.createJob(prov, 1e6, block.timestamp + 600, bytes32(0), 0, false);
        assertEq(esc.owed(), 1e6, "owed = the job only");
        // the cap is still enforced on owed funds
        vm.prank(owner);
        esc.setLimits(50e6, 50e6, 50e6);
        for (uint256 i = 0; i < 49; i++) {
            vm.prank(buyer);
            esc.createJob(prov, 1e6, block.timestamp + 600, bytes32(0), 0, false);
        }
        vm.prank(buyer);
        vm.expectRevert(bytes("escrow at launch limit"));
        esc.createJob(prov, 1e6, block.timestamp + 600, bytes32(0), 0, false);
        vm.prank(prov);
        esc.commitResult(id, keccak256("r"));
        vm.prank(buyer);
        esc.release(id); // frees 1 USDC of capacity
        vm.prank(buyer);
        esc.createJob(prov, 1e6, block.timestamp + 600, bytes32(0), 0, false);
        assertEq(tk.balanceOf(address(esc)), cap + 50e6, "donation stays (no sweep) + 50 owed");
        assertEq(esc.owed(), 50e6, "owed");
    }

    /// Audit #10 in disputes: a verifier blocklisted before its verdict is credited its fee (slashed from the provider's
    /// deposit INTO the escrow, then paid with the pull-payment rule); the buyer is still made whole.
    function test_blocklisted_verifier_fee_credited_in_dispute() public {
        address vA = address(0xAA01);
        address vB = address(0xAA02);
        address vC = address(0xAA03); // H1: three verifiers at hire time by default
        vm.prank(owner);
        reg.setVerifierParams(1e6, 0);
        for (uint256 i = 0; i < 3; i++) {
            address v = i == 0 ? vA : (i == 1 ? vB : vC);
            tk.mint(v, 10e6);
            vm.startPrank(v);
            tk.approve(address(reg), 10e6);
            reg.register(i == 0 ? bytes(hex"0024080112207a01") : (i == 1 ? bytes(hex"0024080112207a02") : bytes(hex"0024080112207a03")), "", 10e6, 1);
            vm.stopPrank();
        }
        tk.mint(prov, 2e6);
        vm.startPrank(prov);
        tk.approve(address(reg), 2e6);
        reg.addStake(2e6);
        vm.stopPrank();
        uint256 b0 = tk.balanceOf(buyer);
        vm.prank(buyer);
        uint256 id = esc.createJob(prov, 1e6, block.timestamp + 600, bytes32(0), 0, true);
        vm.prank(prov);
        esc.commitResult(id, keccak256("garbage"));
        vm.prank(buyer);
        esc.challenge(id);
        vm.roll(vm.getBlockNumber() + 1);
        esc.assignVerifier(id);
        (address v,,,,,,,) = esc.challenges(id);
        assertTrue(v == vA || v == vB || v == vC, "drawn");
        tk.blacklist(v, true);
        vm.prank(v);
        esc.submitVerdict(id, false, bytes32(0));
        uint256 fee = esc.verifierFee(esc.bondFor(buyer, 1e6) == 0 ? 0 : 100_000);
        assertEq(esc.credits(v), fee, "verifier fee credited, settlement went through");
        assertEq(tk.balanceOf(buyer), b0, "buyer made whole (amount + bond back)");
        assertEq(esc.owed(), fee, "only the credit is owed");
        assertEq(tk.balanceOf(address(esc)), fee, "escrow holds exactly the credit");
    }
}
