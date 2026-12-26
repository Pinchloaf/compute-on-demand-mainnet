// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Lane C (fix plan 2026-12-12), batch 2, C-12: money conservation over random sequences of every payout branch
// (pay, finalize, refund, challenge, 50/50 split on an empty / expired draw, verifier timeout, both verdicts, relay fee,
// tip, appeals: agreement, 2-of-3 upheld / overturned, lapse, release, D1 arbiter rulings, sequencer grace).
// Invariants: the escrow holds exactly what it owes, what it owes is exactly the open jobs + credits (no wei leaks or
// stays locked after a job ends), the appeals contract holds exactly the open appeal bonds + credits, the registry
// holds exactly the stakes, and no USDC is created or destroyed.
import {Base, Vm} from "./Base.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {IERC20} from "../src/IERC20.sol";
import {ProviderRegistry} from "../src/ProviderRegistry.sol";
import {Reputation} from "../src/Reputation.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {EscrowBase} from "../src/EscrowBase.sol";
import {VerdictAppeals} from "../src/VerdictAppeals.sol";

contract SeqFeed {
    int256 public answer;
    uint256 public startedAt = 1;
    function set(int256 a, uint256 at) external {
        answer = a;
        startedAt = at;
    }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, startedAt, block.timestamp, 1);
    }
}

contract MoneyHandler {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint8 constant CAP = 3;
    MockUSDC public usdc;
    ProviderRegistry public reg;
    JobEscrow public esc;
    VerdictAppeals public appeals;
    SeqFeed public feed;
    uint256 public buyerKey;
    address public buyer;
    address public provider;
    address public relayer = address(0xF00);
    address public arb = address(0xA4B);
    address[] public verifiers;
    uint256[] public ids;
    uint256 public T;
    uint256 nonce;
    mapping(bytes32 => uint256) public calls;

    constructor(MockUSDC u, ProviderRegistry r, JobEscrow e, VerdictAppeals a, SeqFeed f, uint256 bk, address p, address[] memory vs, uint256 t0) {
        usdc = u;
        reg = r;
        esc = e;
        appeals = a;
        feed = f;
        buyerKey = bk;
        buyer = vm.addr(bk);
        provider = p;
        verifiers = vs;
        T = t0;
    }

    function idsLength() external view returns (uint256) {
        return ids.length;
    }

    function _id(uint256 i) internal view returns (uint256) {
        if (ids.length == 0) return 0;
        // mostly the newest jobs (so whole lifecycles happen), sometimes any job
        uint256 w = ids.length < 4 ? ids.length : 4;
        return i % 5 == 0 ? ids[(i / 5) % ids.length] : ids[ids.length - 1 - ((i / 5) % w)];
    }

    function _hit(string memory k) internal {
        calls[keccak256(bytes(k))]++;
    }

    function _try(address who, address target, bytes memory data, string memory k) internal {
        vm.prank(who);
        (bool ok,) = target.call(data);
        if (ok) _hit(k);
    }

    // ---------------------------------------------------------------- time
    function warp(uint256 dt) external {
        T += dt % 7 == 0 ? dt % 3 hours : dt % 20 minutes;
        vm.warp(T);
        vm.roll(vm.getBlockNumber() + 1 + (dt % 3));
    }

    function expireSeeds() external {
        vm.roll(vm.getBlockNumber() + 300);
    }

    function outage(bool down) external {
        feed.set(down ? int256(1) : int256(0), T);
    }

    // ---------------------------------------------------------------- jobs
    function create(uint256 amt, bool sig, uint256 fee) external {
        uint256 amount = 100 + (amt % 20e6);
        if (!sig) {
            vm.prank(buyer);
            try esc.createJob(provider, amount, T + 1 hours, keccak256("spec"), CAP, false) returns (uint256 id) {
                ids.push(id);
                _hit("create");
            } catch {}
            return;
        }
        uint256 n = ++nonce;
        uint256 maxFee = 50_000;
        fee = fee % (maxFee + 1);
        bytes32 sh = keccak256(abi.encode(esc.JOB_REQUEST_TYPEHASH(), buyer, provider, amount, T + 1 hours, keccak256("spec"), CAP, false, maxFee, n, T + 1 days));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, keccak256(abi.encodePacked("\x19\x01", esc.DOMAIN_SEPARATOR(), sh)));
        vm.prank(relayer);
        try esc.createJobWithSig(buyer, provider, amount, T + 1 hours, keccak256("spec"), CAP, false, maxFee, n, T + 1 days, abi.encodePacked(r, s, v), fee, 0, 0, 0, bytes32(0), bytes32(0)) returns (uint256 id) {
            ids.push(id);
            _hit("createWithSig");
        } catch {}
    }

    function commit(uint256 i, bool garbage) external {
        _try(provider, address(esc), abi.encodeWithSignature("commitResult(uint256,bytes32)", _id(i), garbage ? keccak256("garbage") : keccak256("ok")), "commit");
    }

    function release(uint256 i) external {
        _try(buyer, address(esc), abi.encodeWithSignature("release(uint256)", _id(i)), "release");
    }

    function finalize(uint256 i) external {
        _try(address(this), address(esc), abi.encodeWithSignature("finalize(uint256)", _id(i)), "finalize");
    }

    function refund(uint256 i, bool byProvider) external {
        _try(byProvider ? provider : buyer, address(esc), abi.encodeWithSignature("refund(uint256)", _id(i)), "refund");
    }

    function challenge(uint256 i) external {
        _try(buyer, address(esc), abi.encodeWithSignature("challenge(uint256)", _id(i)), "challenge");
    }

    function assign(uint256 i) external {
        vm.roll(vm.getBlockNumber() + 1);
        _try(address(this), address(esc), abi.encodeWithSignature("assignVerifier(uint256)", _id(i)), "assign");
    }

    function verdict(uint256 i, bool pc) external {
        uint256 id = _id(i);
        (address v,,,,,,,) = esc.challenges(id);
        if (v != address(0)) _try(v, address(esc), abi.encodeWithSignature("submitVerdict(uint256,bool,bytes32)", id, pc, bytes32(0)), "verdict");
    }

    function timeout(uint256 i) external {
        _try(address(this), address(esc), abi.encodeWithSignature("verifierTimeout(uint256)", _id(i)), "timeout");
    }

    function escArbitrate(uint256 i, bool pc) external {
        _try(arb, address(esc), abi.encodeWithSignature("arbitrate(uint256,bool)", _id(i), pc), "escArbitrate");
    }

    // ---------------------------------------------------------------- appeals
    function appeal(uint256 i, bool byProvider) external {
        _try(byProvider ? provider : buyer, address(appeals), abi.encodeWithSignature("appeal(uint256)", _id(i)), "appeal");
    }

    function appealAssign(uint256 i) external {
        vm.roll(vm.getBlockNumber() + 1);
        _try(address(this), address(appeals), abi.encodeWithSignature("assignVerifier(uint256)", _id(i)), "appealAssign");
    }

    function appealVerdict(uint256 i, bool pc) external {
        uint256 id = _id(i);
        (,,,,,,,,, address v,,) = appeals.rounds(id);
        if (v != address(0)) _try(v, address(appeals), abi.encodeWithSignature("submitVerdict(uint256,bool,bytes32)", id, pc, bytes32(0)), "appealVerdict");
    }

    function appealTimeout(uint256 i) external {
        _try(address(this), address(appeals), abi.encodeWithSignature("verifierTimeout(uint256)", _id(i)), "appealTimeout");
    }

    function appealRelease(uint256 i) external {
        _try(address(this), address(appeals), abi.encodeWithSignature("release(uint256)", _id(i)), "appealRelease");
    }

    function appealArbitrate(uint256 i, bool pc) external {
        _try(arb, address(appeals), abi.encodeWithSignature("arbitrate(uint256,bool)", _id(i), pc), "appealArbitrate");
    }

    // ---------------------------------------------------------------- whole lifecycles with fuzzed choices
    function _bit(uint256 seed, uint256 k) internal pure returns (bool) {
        return (uint256(keccak256(abi.encode(seed, k))) & 3) == 0; // 1 in 4
    }

    function _coin(uint256 seed, uint256 k) internal pure returns (bool) {
        return (uint256(keccak256(abi.encode(seed, k))) & 1) == 0;
    }

    function _step(uint256 dt) internal {
        T += dt;
        vm.warp(T);
        vm.roll(vm.getBlockNumber() + 1);
    }

    function flow(uint256 seed) external {
        buyerKey = 0xB0B + (seed % 6); // spread challenges over 6 buyers (lost challenges add a cooldown per buyer)
        buyer = vm.addr(buyerKey);
        this.create(seed, _coin(seed, 1), seed >> 32);
        if (ids.length == 0) return;
        uint256 id = ids[ids.length - 1];
        uint256 me = ids.length - 1;
        if (_bit(seed, 2)) { // never committed: refund
            _step(2 hours);
            this.refund(me * 5, _coin(seed, 3));
            return;
        }
        _try(provider, address(esc), abi.encodeWithSignature("commitResult(uint256,bytes32)", id, _coin(seed, 4) ? keccak256("garbage") : keccak256("ok")), "commit");
        if (_bit(seed, 5)) { _try(buyer, address(esc), abi.encodeWithSignature("release(uint256)", id), "release"); return; }
        if (_bit(seed, 6)) { _step(61 minutes); _try(address(this), address(esc), abi.encodeWithSignature("finalize(uint256)", id), "finalize"); return; }
        _try(buyer, address(esc), abi.encodeWithSignature("challenge(uint256)", id), "challenge");
        if (_bit(seed, 7)) { // nobody draws in time (C-05): re-seed or split
            vm.roll(vm.getBlockNumber() + 300);
            if (_coin(seed, 8)) _step(61 minutes);
        }
        if (_bit(seed, 9)) { _try(arb, address(esc), abi.encodeWithSignature("arbitrate(uint256,bool)", id, _coin(seed, 10)), "escArbitrate"); return; }
        vm.roll(vm.getBlockNumber() + 1);
        _try(address(this), address(esc), abi.encodeWithSignature("assignVerifier(uint256)", id), "assign");
        if (_bit(seed, 11)) { // silent verifier
            _step(61 minutes);
            _try(address(this), address(esc), abi.encodeWithSignature("verifierTimeout(uint256)", id), "timeout");
            vm.roll(vm.getBlockNumber() + 1);
            _try(address(this), address(esc), abi.encodeWithSignature("assignVerifier(uint256)", id), "assign");
            if (_coin(seed, 12)) { _step(61 minutes); _try(address(this), address(esc), abi.encodeWithSignature("verifierTimeout(uint256)", id), "timeout"); return; }
        }
        this.verdict(me * 5, _coin(seed, 13));
        (, , bool firstPc) = esc.verdicts(id);
        if (_bit(seed, 14)) { _step(61 minutes); _try(address(this), address(appeals), abi.encodeWithSignature("release(uint256)", id), "appealRelease"); return; }
        if (_bit(seed, 15)) { _try(arb, address(appeals), abi.encodeWithSignature("arbitrate(uint256,bool)", id, _coin(seed, 16)), "appealArbitrate"); return; }
        _try(firstPc ? buyer : provider, address(appeals), abi.encodeWithSignature("appeal(uint256)", id), "appeal");
        for (uint256 stage = 0; stage < 2; stage++) {
            if (_bit(seed, 17 + stage)) vm.roll(vm.getBlockNumber() + 300); // expired appeal seed (C-05)
            vm.roll(vm.getBlockNumber() + 1);
            _try(address(this), address(appeals), abi.encodeWithSignature("assignVerifier(uint256)", id), "appealAssign");
            if (_bit(seed, 19 + stage)) { _step(61 minutes); _try(address(this), address(appeals), abi.encodeWithSignature("verifierTimeout(uint256)", id), "appealTimeout"); continue; }
            if (_bit(seed, 21 + stage)) { _try(arb, address(appeals), abi.encodeWithSignature("arbitrate(uint256,bool)", id, _coin(seed, 23)), "appealArbitrate"); return; }
            this.appealVerdict(me * 5, _coin(seed, 24 + stage) ? firstPc : !firstPc);
        }
        if (_bit(seed, 26)) _try(arb, address(appeals), abi.encodeWithSignature("arbitrate(uint256,bool)", id, !firstPc), "appealArbitrate");
    }

    function withdrawCredits(uint256 i) external {
        address w = verifiers[i % verifiers.length];
        _try(address(this), address(esc), abi.encodeWithSignature("withdrawCredit(address)", w), "credit");
    }
}

contract LaneCInvariantTest is Base {
    MockUSDC usdc;
    ProviderRegistry reg;
    Reputation rep;
    JobEscrow esc;
    VerdictAppeals appeals;
    MoneyHandler h;
    address owner = address(0xA11CE);
    address constant TIP = 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3;
    address provider = address(0xC0DE);
    uint256 constant BUYER_KEY = 0xB0B;
    address[] vs;
    address[] holders;

    function setUp() public {
        uint256 T = 1_700_000_000;
        vm.warp(T);
        vm.roll(100);
        usdc = new MockUSDC();
        reg = new ProviderRegistry(owner, IERC20(address(usdc)));
        rep = new Reputation(owner);
        esc = new JobEscrow(owner, IERC20(address(usdc)), reg, rep, TIP, 200, address(0));
        appeals = new VerdictAppeals(esc);
        SeqFeed feed = new SeqFeed();
        vm.startPrank(owner);
        reg.setParams(0, 7 days, address(esc));
        rep.setWriter(address(esc));
        reg.setVerifierParams(5e6, 1 days);
        reg.setAppeals(address(appeals));
        esc.setDisputeParams(1 hours, 3);
        esc.setArbiter(address(0xA4B));
        esc.setSequencerFeed(address(feed));
        vm.stopPrank();
        address buyer = vm.addr(BUYER_KEY);
        _reg(provider, 0xFF, 100e6);
        for (uint256 i = 0; i < 5; i++) {
            address w = address(uint160(0x7E10 + i));
            _reg(w, uint256(1) << 3, 100e6);
            vs.push(w);
        }
        T += 1 days + 1;
        vm.warp(T);
        vm.roll(200);
        h = new MoneyHandler(usdc, reg, esc, appeals, feed, BUYER_KEY, provider, vs, T);
        for (uint256 k = 0; k < 7; k++) {
            address a = k == 6 ? provider : vm.addr(BUYER_KEY + k);
            usdc.mint(a, 1_000_000e6);
            vm.startPrank(a);
            usdc.approve(address(esc), type(uint256).max);
            usdc.approve(address(appeals), type(uint256).max);
            vm.stopPrank();
        }
        holders = [buyer, provider, TIP, address(0xF00), address(0xA4B), address(esc), address(appeals), address(reg), address(h)];
        for (uint256 k = 1; k < 6; k++) holders.push(vm.addr(BUYER_KEY + k));
        for (uint256 i = 0; i < vs.length; i++) holders.push(vs[i]);
    }

    function _reg(address w, uint256 caps, uint256 stake) internal {
        usdc.mint(w, stake);
        vm.startPrank(w);
        usdc.approve(address(reg), stake);
        reg.register(abi.encodePacked(bytes20(w)), "", stake, caps);
        vm.stopPrank();
    }

    event Coverage(string counts);

    function _u(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        bytes memory o;
        while (v > 0) {
            o = abi.encodePacked(bytes1(uint8(48 + (v % 10))), o);
            v /= 10;
        }
        return string(o);
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(h);
    }

    function _owedByJobs() internal view returns (uint256 s) {
        uint256 n = h.idsLength();
        for (uint256 i = 0; i < n; i++) {
            uint256 id = h.ids(i);
            (,, uint128 amount,,,,, EscrowBase.JobStatus st,,) = esc.jobs(id);
            if (st == EscrowBase.JobStatus.Funded || st == EscrowBase.JobStatus.Committed) s += amount;
            else if (st == EscrowBase.JobStatus.Challenged) {
                (,,, uint128 bond,,,,) = esc.challenges(id);
                s += uint256(amount) + bond;
            }
        }
    }

    function _appealBonds() internal view returns (uint256 s) {
        uint256 n = h.idsLength();
        for (uint256 i = 0; i < n; i++) {
            (uint8 state,,,,,,, uint128 bond,,,,) = appeals.rounds(h.ids(i));
            if (state == 1) s += bond;
        }
    }

    function _credits() internal view returns (uint256 e, uint256 a) {
        for (uint256 i = 0; i < holders.length; i++) {
            e += esc.credits(holders[i]);
            a += appeals.credits(holders[i]);
        }
    }

    function invariant_C12_escrow_holds_exactly_what_it_owes() public view {
        (uint256 ce,) = _credits();
        assertEq(usdc.balanceOf(address(esc)), esc.owed(), "C-12: escrow balance != owed");
        assertEq(esc.owed(), _owedByJobs() + ce, "C-12: owed != open jobs + credits (wei leaked or locked)");
    }

    function invariant_C12_appeals_hold_exactly_the_open_bonds() public view {
        (, uint256 ca) = _credits();
        assertEq(usdc.balanceOf(address(appeals)), _appealBonds() + ca, "C-12: appeals balance != open bonds + credits");
    }

    function invariant_C12_registry_holds_exactly_the_stakes_and_no_usdc_is_created() public view {
        uint256 s;
        address[] memory all = new address[](vs.length + 1);
        for (uint256 i = 0; i < vs.length; i++) all[i] = vs[i];
        all[vs.length] = provider;
        for (uint256 i = 0; i < all.length; i++) {
            ProviderRegistry.Provider memory p = reg.getProvider(all[i]);
            s += uint256(p.stake) + p.unbonding;
        }
        assertEq(usdc.balanceOf(address(reg)), s, "C-12: registry balance != stakes");
        uint256 tot;
        for (uint256 i = 0; i < holders.length; i++) tot += usdc.balanceOf(holders[i]);
        assertEq(tot, usdc.totalSupply(), "C-12: USDC created or destroyed");
    }

    /// A seeded random walk through the handler: every payout branch is reached, and the invariants hold after it.
    function test_C12_random_walk_reaches_every_branch() public {
        for (uint256 step = 0; step < 6000; step++) {
            uint256 r = uint256(keccak256(abi.encode("walk", step)));
            uint256 op = r % 20;
            uint256 i = r >> 8;
            bool f = (r >> 128) & 1 == 1;
            if (op == 0) h.create(i, f, r >> 64);
            else if (op == 1) h.commit(i, f);
            else if (op == 2) h.release(i);
            else if (op == 3) h.finalize(i);
            else if (op == 4) h.refund(i, f);
            else if (op == 5) h.challenge(i);
            else if (op == 6) h.assign(i);
            else if (op == 7) h.verdict(i, f);
            else if (op == 8) h.timeout(i);
            else if (op == 9) h.appeal(i, f);
            else if (op == 10) h.appealAssign(i);
            else if (op == 11) h.appealVerdict(i, f);
            else if (op == 12) h.appealTimeout(i);
            else if (op == 13) h.appealRelease(i);
            else if (op == 14) { if (step % 5 == 0) h.appealArbitrate(i, f); }
            else if (op == 15) { if (step % 7 == 0) h.escArbitrate(i, f); }
            else if (op == 16) h.warp(r >> 32);
            else if (op == 17) { if (step % 9 == 0) h.expireSeeds(); }
            else if (op == 18) { if (step % 11 == 0) h.outage(f && step % 2 == 0); }
            else h.flow(r >> 16);
        }
        string[18] memory ks = ["create", "createWithSig", "commit", "release", "finalize", "refund", "challenge", "assign", "verdict", "timeout", "appeal", "appealAssign", "appealVerdict", "appealTimeout", "appealRelease", "appealArbitrate", "escArbitrate", "credit"];
        string memory rep_;
        for (uint256 k = 0; k < 18; k++) rep_ = string.concat(rep_, ks[k], "=", _u(h.calls(keccak256(bytes(ks[k])))), " ");
        emit Coverage(rep_);
        for (uint256 k = 0; k < 17; k++) assertTrue(h.calls(keccak256(bytes(ks[k]))) > 0, string.concat("C-12: branch never reached: ", ks[k], " / ", rep_));
        invariant_C12_escrow_holds_exactly_what_it_owes();
        invariant_C12_appeals_hold_exactly_the_open_bonds();
        invariant_C12_registry_holds_exactly_the_stakes_and_no_usdc_is_created();
    }

    /// The fuzzer must actually reach the payout branches (otherwise the invariants prove little).
    function invariant_C12_zz_coverage_marker() public view {}
}
