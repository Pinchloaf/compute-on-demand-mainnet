// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer} from "../IERC20.sol";
import "./IGovCore.sol";

interface ITimelockGov {
    function queue(bytes32 id, uint256 delay, bytes32 h) external;
    function cancel(bytes32 id) external;
    function execute(bytes32 id, address[] calldata targets, bytes[] calldata datas) external;
    function minDelay() external view returns (uint256);
}

interface IBookGov {
    function reviewOk(bytes32 id) external view returns (bool);
    function challenged(bytes32 id) external view returns (bool);
    function allFailed(bytes32 id) external view returns (bool);
    function fund(bytes32 id, uint256 amount) external;
    function slashPassers(bytes32 id, address flagger) external;
    function huntConfirmed(bytes32 id) external view returns (bool);
    function huntHunter(bytes32 id) external view returns (address);
}

interface IReleaseStatus {
    function statusOf(uint256 idx) external view returns (uint8);
}

interface IParamsClass {
    function classOf(bytes calldata data) external view returns (uint8 cls, uint8 tier);
}

/// @title Governor - staker governance (lane G, design 2.1, Darren GD1-GD11 2026-12-12).
/// @notice Voting power = registry stake held continuously for the stake age before the proposal's snapshot, capped
/// at 100 USDC per wallet (GD2); no token (GD1). The class of a proposal follows from what it calls. Support,
/// quorum and wallet minimums are bytecode constants. Every time constant is governable inside hard bounds:
/// raising one is a settings vote, lowering one is a class G vote and at most halves it. The guardian (GD3) can
/// only veto queued proposals until an immutable expiry, and can renounce early.
contract Governor {
    using SafeTransfer for IERC20;

    enum State { None, Review, Voting, Defeated, Succeeded, Queued, Executed, Failed, Expired, Vetoed, Canceled, Flagged }

    struct Proposal {
        address proposer;
        uint8 cls;
        uint8 tier;
        State status; // stored terminal/queue status; None while review/voting/succeeded
        uint8 ext; // late-swing extensions used
        bool failedOnce;
        bool settled; // open-proposal counters freed
        bool bondPaid;
        bool hunted; // G-10: a confirmed bounty-hunter proof already extended the vote once
        bool free; // A2-01b: revoke-only batch, not counted against the class cap or bond scaling
        uint64 snap;
        uint64 reviewEnd;
        uint64 voteEnd;
        uint64 eta;
        uint64 doneAt;
        uint32 voters;
        uint128 bond;
        uint128 forV;
        uint128 againstV;
        uint128 abstainV;
        bytes32 batch; // keccak256(abi.encode(targets, datas))
        bytes32 target; // class F: the flagged proposal
    }

    uint256 public constant MAX_TIME = 90 days;
    uint256 public constant POWER_CAP = 100e6; // GD2: at most 100 USDC of stake counts per wallet
    uint256 public constant MAX_ACTIONS = 24;
    bytes32 public constant BALLOT_TYPEHASH = keccak256("Ballot(bytes32 id,uint8 support,address voter,uint256 nonce,uint256 deadline)");

    IERC20 public immutable token;
    bool public immutable testnet;
    uint256 public immutable guardianExpiresAt;
    uint256 public immutable bondS;
    uint256 public immutable bondR;
    uint256 public immutable bondG;
    uint256 public immutable feeS;
    uint256 public immutable feeR;
    address public immutable tip;
    bytes32 private immutable _DOMAIN;

    address public admin;
    address public guardian;
    ITimelockGov public timelock;
    address public params;
    address public releases;
    IBookGov public book;
    ISnapshotGov public snapshot;
    IRegistryGov public registry0;

    uint256[18] public times;
    mapping(bytes32 => Proposal) internal _p;
    mapping(bytes32 => mapping(address => uint8)) public voted; // 0 none, 1 against, 2 for, 3 abstain
    mapping(address => uint256) public nonces;
    mapping(address => mapping(uint8 => bytes32)) public openOf;
    mapping(uint8 => uint256) public openCount;
    mapping(uint8 => bytes32[]) internal _live; // A2-08: counted proposals of each class not yet settled (<= 5)
    mapping(address => mapping(uint8 => uint256)) public proposerUntil; // A2-01a: spam defeat => no new proposal of the class until
    mapping(bytes32 => uint256) public blockedUntil; // payload hash => re-proposal cooldown end
    mapping(bytes32 => bytes32) public flagOf; // target => open flag proposal
    mapping(address => bytes32[]) internal _yes;
    uint256 public proposalNonce;
    bytes32 public executing;
    uint256 private _lock = 1;
    bool private _bypass;

    event Proposed(bytes32 indexed id, address indexed proposer, uint8 cls, uint8 tier, address[] targets, bytes[] datas, bytes32 descHash, uint64 snap, uint64 reviewEnd, uint64 voteEnd);
    event Voted(bytes32 indexed id, address indexed voter, uint8 support, uint256 weight);
    event Extended(bytes32 indexed id, uint64 voteEnd);
    event Queued(bytes32 indexed id, uint64 eta);
    event Executed(bytes32 indexed id);
    event ExecutionFailed(bytes32 indexed id, bool final_);
    event Vetoed(bytes32 indexed id);
    event GuardianRenounced();
    event Flagged(bytes32 indexed target, bytes32 indexed flagId);
    event BondPaid(bytes32 indexed id, address to, uint256 amount, address tipTo, uint256 tipAmount);
    event TimeSet(uint256 indexed i, uint256 oldValue, uint256 newValue);
    event HuntExtended(bytes32 indexed id, uint64 voteEnd);

    constructor(IERC20 token_, bool testnet_, address guardian_, uint256 guardianLife, uint256[3] memory bonds, uint256[2] memory fees, uint256[18] memory t, address tip_) {
        require(!(testnet_ && block.chainid == 8453), "testnet profile on mainnet");
        require(guardianLife <= 400 days && tip_ != address(0), "params");
        if (!testnet_) require(bonds[0] >= 50e6 && bonds[1] >= 500e6 && bonds[2] >= 1_000e6, "GD6 bonds");
        require(bonds[0] > 0 && bonds[1] >= bonds[0] && bonds[2] >= bonds[1], "bonds");
        token = token_;
        testnet = testnet_;
        guardian = guardian_;
        guardianExpiresAt = block.timestamp + guardianLife;
        (bondS, bondR, bondG) = (bonds[0], bonds[1], bonds[2]);
        (feeS, feeR) = (fees[0], fees[1]);
        tip = tip_;
        for (uint256 i; i < 18; ++i) {
            require(t[i] >= floor(i) && t[i] <= MAX_TIME, "time bounds");
            times[i] = t[i];
        }
        _order();
        admin = msg.sender;
        _DOMAIN = keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), keccak256("CoDGovernor"), keccak256("1"), block.chainid, address(this)));
    }

    function bootstrap(address timelock_, address params_, address releases_, address book_, address snapshot_, address registry0_) external {
        require(msg.sender == admin && timelock_ != address(0), "bootstrap");
        timelock = ITimelockGov(timelock_);
        params = params_;
        releases = releases_;
        book = IBookGov(book_);
        snapshot = ISnapshotGov(snapshot_);
        registry0 = IRegistryGov(registry0_);
        admin = address(0);
        require(timelock.minDelay() <= times[GovTypes.TL_T0], "timelock floor");
    }

    modifier nonReentrant() virtual {
        require(_lock == 1, "reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    // ------------------------------------------------------------------ time constants (hard floors)
    /// @notice Hard floor of a time constant: the mainnet values of design 2.1 (GD7: proposer age 30 d), or 5 min
    /// on the testnet profile (refused on Base mainnet).
    function floor(uint256 i) public view returns (uint256) {
        if (testnet) return i == GovTypes.SWING ? 1 minutes : 5 minutes;
        uint32[18] memory m = [uint32(30 days), 7 days, 2 days, 5 days, 7 days, 3 days, 5 days, 7 days, 5 days, 24 hours, 2 days, 7 days, 14 days, 30 days, 14 days, 3 days, 24 hours, 7 days];
        return m[i];
    }

    function setTime(uint256 i, uint256 v) external {
        require(msg.sender == address(timelock), "not timelock");
        require(v >= floor(i) && v <= MAX_TIME, "time bounds");
        uint256 cur = times[i];
        require(v <= cur * 2 && v * 2 >= cur, "step"); // RT1-10: at most x2 or /2 per vote
        // A6-01: direction determines class (S vs G) and tier (1 vs 3), so re-check at execution.
        // If the actual change against current value is not a permitted Class S raise, require Class G tier 3.
        bool sRaise = v > cur && (i == GovTypes.REVIEW_S || i == GovTypes.VOTE_S || i == GovTypes.TL_T0 || i == GovTypes.TL_T0 + 1);
        if (!sRaise && executing != 0) require(_p[executing].cls == GovTypes.G && _p[executing].tier == 3, "class");
        times[i] = v;
        _order();
        emit TimeSet(i, cur, v);
    }

    function _order() private view {
        uint256 t0 = GovTypes.TL_T0;
        require(times[t0] <= times[t0 + 1] && times[t0 + 1] <= times[t0 + 2] && times[t0 + 2] <= times[t0 + 3], "tier order");
        // A2-03: the 3 late-swing extensions together never exceed the shortest vote
        require(3 * times[GovTypes.SWING] <= times[GovTypes.VOTE_S], "swing");
    }

    /// @notice A3-03: true once an executed proposal can no longer be flagged: FLAG_WINDOW + TL_T1 after execution and any
    /// flag opened against it has ended without passing (a passed flag leaves it Flagged, or Expired if never executed: false).
    function flagSettled(bytes32 target) external view returns (bool) {
        Proposal storage t = _p[target];
        bytes32 f = flagOf[target];
        // A4 probation edge: a flag that passed its vote but was never queued / executed ends as Expired; that is NOT a
        // settled flag (fail-safe: the registry stays in probation; anyone could have queued and executed the flag)
        return t.status == State.Executed && block.timestamp > t.doneAt + times[GovTypes.FLAG_WINDOW] + times[GovTypes.TL_T0 + 1] && (f == 0 || _ended(f) && state(f) != State.Expired);
    }

    /// @notice A5-04: the timelock tier of the proposal being executed (type(uint8).max outside an execution; the Timelock
    /// only executes for this Governor, so a ParamRegistry.set always runs inside one).
    function execTier() external view returns (uint8) {
        return executing == 0 ? type(uint8).max : _p[executing].tier;
    }

    function flagWindow() external view returns (uint256) {
        return times[GovTypes.FLAG_WINDOW];
    }

    // ------------------------------------------------------------------ power
    /// @notice Voting weight: the lowest stake held over [snap - stakeAge, snap], capped at 100 USDC (GT-1, GT-2).
    function weightAt(address w, uint256 snap) public view virtual returns (uint256 v) {
        uint256 age = times[GovTypes.STAKE_AGE];
        if (snap < age) return 0;
        v = snapshot.minStakeOver(w, snap - age, snap);
        if (v > POWER_CAP) v = POWER_CAP;
    }

    /// @notice GD7: a verifier whose stake (>= the verifier stake) has been in place for the proposer age.
    function canPropose(address w) public view virtual returns (bool) {
        uint256 age = times[GovTypes.PROPOSER_AGE];
        if (block.timestamp < age) return false;
        if (snapshot.minStakeOver(w, block.timestamp - age, block.timestamp) < registry0.verifierStake()) return false;
        uint256 n = snapshot.registryCount();
        for (uint256 i; i < n; ++i) {
            uint256 since = IRegistryGov(snapshot.registries(i)).verifierSince(w);
            if (since != 0 && since + age <= block.timestamp) return true;
        }
        return false;
    }

    // ------------------------------------------------------------------ propose
    function _classify(address target, bytes calldata data) internal view virtual returns (uint8 cls, uint8 tier) {
        require(data.length >= 4, "data");
        if (target == params) return IParamsClass(params).classOf(data);
        bytes4 sel = bytes4(data[:4]);
        if (target == releases) {
            // A2-01b: a revoke must name a live endorsed entry (no squatting with revoke(999))
            if (sel == bytes4(keccak256("revoke(uint256)"))) require(IReleaseStatus(releases).statusOf(abi.decode(data[4:], (uint256))) == 1, "revoke: not endorsed");
            else require(sel == bytes4(keccak256("endorse(uint8,uint64,uint32,uint32,bytes32,bytes32,bytes32,bytes32[])")) || sel == bytes4(keccak256("setSignerKey(address)")), "release action");
            return (GovTypes.R, 2);
        }
        if (target == address(this) && sel == this.setTime.selector) {
            (uint256 i, uint256 v) = abi.decode(data[4:], (uint256, uint256));
            require(i < GovTypes.NTIMES, "index");
            require(v <= times[i] * 2 && v * 2 >= times[i], "step");
            require(v != times[i], "no-op"); // A2-01a: no zero-cost no-op slot holders
            // RT1-10 / A2-03: lowering a delay is class G; so is raising any time on the remedy path (R/G/F review and vote,
            // T2/T3 timelock, grace, swing, raise interval, cooldown) or one that shrinks the electorate (proposer / stake
            // age). Only the class S review / vote, T0/T1 timelock and the flag window may be raised by a settings vote.
            // A3-01: FLAG_WINDOW changes are class G either way (a raise would otherwise reopen old proposals to flags)
            return v > times[i] && (i == GovTypes.REVIEW_S || i == GovTypes.VOTE_S || i == GovTypes.TL_T0 || i == GovTypes.TL_T0 + 1) ? (GovTypes.S, 1) : (GovTypes.G, 3);
        }
        revert("target not governable");
    }

    function propose(address[] calldata targets, bytes[] calldata datas, bytes32 descHash) external nonReentrant returns (bytes32 id) {
        uint256 n = targets.length;
        require(n > 0 && n <= MAX_ACTIONS && datas.length == n, "actions");
        require(canPropose(msg.sender), "GD7: not an aged verifier");
        uint8 cls;
        uint8 tier;
        bool revokeOnly = true;
        for (uint256 i; i < n; ++i) {
            (uint8 c, uint8 t) = _classify(targets[i], datas[i]);
            if (c > cls) cls = c;
            if (t > tier) tier = t;
            if (targets[i] != releases || bytes4(datas[i][:4]) != bytes4(keccak256("revoke(uint256)"))) revokeOnly = false;
        }
        if (cls == GovTypes.G) tier = 3;
        bytes32 batch = keccak256(abi.encode(targets, datas));
        _prune(cls); // settles ended proposals first, so a just-defeated payload is already cooling down
        _cooldownGate(batch);
        _bypass = revokeOnly; // RT1-06: a revoke can always be proposed, whatever squats the release slots
        // RT1-06 / RT1-13: bonds scale with the open proposals of the class (x2 with one open, x3 with two ...)
        uint256 bond = (cls == GovTypes.S ? bondS : cls == GovTypes.R ? bondR : bondG) * (cls == GovTypes.G || revokeOnly ? 1 : 1 + openCount[cls]);
        id = _open(cls, tier, batch, bytes32(0), bond);
        _bypass = false;
        uint256 fee = cls == GovTypes.S ? feeS : feeR;
        if (fee != 0) {
            token.safeTransferFrom(msg.sender, address(book), fee);
            book.fund(id, fee);
        }
        Proposal storage p = _p[id];
        emit Proposed(id, msg.sender, cls, tier, targets, datas, descHash, p.snap, p.reviewEnd, p.voteEnd);
    }

    /// @notice Class F: flag an executed proposal as malicious within the flag window (anyone, with a flag bond equal
    /// to the target's bond). If it passes, the target's bond is forfeited, its pass reviewers are slashed and its
    /// release entry revoked; if it fails, the flag bond goes to the target's proposer.
    function proposeFlag(bytes32 target, bytes32 evidenceHash) external nonReentrant returns (bytes32 id) {
        Proposal storage t = _p[target];
        require(t.status == State.Executed && t.cls != GovTypes.F && block.timestamp <= t.doneAt + times[GovTypes.FLAG_WINDOW], "not flaggable");
        require(flagOf[target] == 0 || _ended(flagOf[target]), "flag open");
        require(msg.sender != t.proposer, "own proposal"); // A2-05: no self-flag squat
        address[] memory tg = new address[](1);
        bytes[] memory dt = new bytes[](1);
        tg[0] = address(this);
        dt[0] = abi.encodeCall(this.applyFlag, (target, msg.sender));
        id = _open(GovTypes.F, 1, keccak256(abi.encode(tg, dt)), target, t.bond);
        flagOf[target] = id;
        Proposal storage p = _p[id];
        emit Proposed(id, msg.sender, GovTypes.F, 1, tg, dt, evidenceHash, p.snap, p.reviewEnd, p.voteEnd);
    }

    /// @dev RT-10a spam limits: the same payload cannot come back for COOLDOWN after a defeat.
    function _cooldownGate(bytes32 batch) internal view virtual {
        require(block.timestamp >= blockedUntil[batch], "same payload cooling down");
    }

    /// @dev RT-10a spam limits: one open proposal per wallet and class, at most 5 S / 2 R / 1 G / 5 F open.
    function _openGate(uint8 cls) internal virtual {
        bytes32 prev = openOf[msg.sender][cls];
        if (prev != 0) {
            require(_ended(prev), "one open proposal per class");
            _settle(prev);
        }
        require(block.timestamp >= proposerUntil[msg.sender][cls], "proposer cooling down");
        // RT1-13: flags have no global cap (one open flag per target and per wallet); RT1-06: revoke-only batches bypass the cap
        require(cls == GovTypes.F || _bypass || openCount[cls] < (cls == GovTypes.S ? 5 : cls == GovTypes.R ? 2 : 1), "too many open proposals");
    }

    function _open(uint8 cls, uint8 tier, bytes32 batch, bytes32 target, uint256 bond) private returns (bytes32 id) {
        _openGate(cls);
        id = keccak256(abi.encode(block.chainid, address(this), cls, batch, msg.sender, ++proposalNonce));
        Proposal storage p = _p[id];
        p.proposer = msg.sender;
        p.cls = cls;
        p.tier = tier;
        p.snap = uint64(block.timestamp - 1); // stake added in this block never counts
        uint256 review = cls == GovTypes.F ? 0 : times[GovTypes.REVIEW_S + cls - 1];
        p.reviewEnd = uint64(block.timestamp + review);
        p.voteEnd = uint64(block.timestamp + review + times[GovTypes.VOTE_S + cls - 1]);
        p.bond = uint128(bond);
        p.batch = batch;
        p.target = target;
        openOf[msg.sender][cls] = id;
        if (_bypass) p.free = true;
        else {
            openCount[cls]++;
            _live[cls].push(id);
        }
        token.safeTransferFrom(msg.sender, address(this), bond);
    }

    // ------------------------------------------------------------------ state
    function state(bytes32 id) public view returns (State) {
        Proposal storage p = _p[id];
        if (p.proposer == address(0)) return State.None;
        if (p.status != State.None) {
            if (p.status == State.Queued && block.timestamp > p.eta + _grace()) return State.Expired;
            return p.status;
        }
        if (block.timestamp < p.reviewEnd) return State.Review;
        if (block.timestamp < p.voteEnd) return State.Voting;
        if (!_passed(p, id)) return State.Defeated;
        if (block.timestamp > p.voteEnd + _grace()) return State.Expired; // never queued
        return State.Succeeded;
    }

    /// @dev GT-7 / RT-10b: a queued (or passed but never queued) proposal expires after the grace period, so a stale
    /// batch cannot be sprung months later.
    function _grace() internal view virtual returns (uint256) {
        return times[GovTypes.GRACE];
    }

    function _ended(bytes32 id) internal view returns (bool) {
        State s = state(id);
        return s == State.Defeated || s == State.Executed || s == State.Expired || s == State.Vetoed || s == State.Canceled || s == State.Flagged || s == State.None;
    }

    /// @dev Support, quorum and wallet minimum by class; a Challenged proposal needs the next stricter class.
    function _passed(Proposal storage p, bytes32 id) internal view virtual returns (bool) {
        uint8 c = p.cls;
        if (c != GovTypes.F && c != GovTypes.G && book.challenged(id)) c++;
        uint256 f = p.forV;
        uint256 a = p.againstV;
        uint256 turnout = f + a + p.abstainV;
        uint256 total = _total(p.snap);
        if (f == 0) return false;
        if (c == GovTypes.S) return f * 2 > f + a && turnout * 10_000 >= total * 1000 && p.voters >= 5;
        if (c == GovTypes.G) return f * 4 >= (f + a) * 3 && turnout * 10_000 >= total * 3000 && p.voters >= 10;
        return f * 3 >= (f + a) * 2 && turnout * 10_000 >= total * 2000 && p.voters >= 7; // R and F
    }

    function proposal(bytes32 id) external view returns (Proposal memory) {
        return _p[id];
    }

    function meta(bytes32 id) external view returns (address, uint64, uint8) {
        Proposal storage p = _p[id];
        return (p.proposer, p.snap, p.cls);
    }

    /// @notice RT2-02: the guardian (and the canary key tied to it) is active: set, not renounced, before its expiry.
    function guardianActive() public view returns (bool) {
        return guardian != address(0) && block.timestamp < guardianExpiresAt;
    }

    function batchOf(bytes32 id) external view returns (bytes32) {
        return _p[id].batch;
    }

    function reviewWindow(bytes32 id) external view returns (uint64 reviewEnd, uint64 voteEnd, uint64 lifeEnd) {
        Proposal storage p = _p[id];
        require(p.proposer != address(0), "no proposal");
        return (p.reviewEnd, p.voteEnd, uint64(p.voteEnd + times[GovTypes.TL_T0 + 3] + 2 * times[GovTypes.GRACE]));
    }

    // ------------------------------------------------------------------ voting
    function castVote(bytes32 id, uint8 support) external nonReentrant {
        _vote(msg.sender, id, support);
    }

    /// @notice EIP-712 ballot (domain: chainId and this governor; per-voter nonce) so a relayer can submit it.
    function castVoteBySig(bytes32 id, uint8 support, address voter, uint256 deadline, bytes calldata sig) external nonReentrant {
        require(block.timestamp <= deadline, "expired");
        require(_recover(_ballotDigest(id, support, voter, deadline), sig) == voter && voter != address(0), "bad signature");
        _vote(voter, id, support);
    }

    /// @dev RT-11a: EIP-712 domain (chainId, this governor) and a per-voter nonce.
    function _ballotDigest(bytes32 id, uint8 support, address voter, uint256 deadline) internal virtual returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", _DOMAIN, keccak256(abi.encode(BALLOT_TYPEHASH, id, support, voter, nonces[voter]++, deadline))));
    }

    function domainSeparator() external view returns (bytes32) {
        return _DOMAIN;
    }

    function _vote(address voter, bytes32 id, uint8 support) internal {
        require(state(id) == State.Voting, "not voting");
        require(support <= 2, "support");
        require(voted[id][voter] == 0, "already voted");
        Proposal storage p = _p[id];
        uint256 w = weightAt(voter, p.snap);
        uint256 c = snapshot.stakeOf(voter); // A3-03: stake purged / unwired / withdrawn since the snapshot does not vote
        if (c < w) w = c;
        require(w > 0, "no voting power");
        bool lead0 = p.forV > p.againstV;
        bool q0 = _quorate(p);
        voted[id][voter] = support + 1;
        p.voters++;
        if (support == 1) {
            p.forV += uint128(w);
            _lockYes(voter, id);
        } else if (support == 0) p.againstV += uint128(w);
        else p.abstainV += uint128(w);
        _maybeExtend(p, id, lead0, q0);
        emit Voted(id, voter, support, w);
    }

    /// @dev RT-06b late-swing guard: a vote in the last SWING that flips the lead or first reaches quorum extends
    /// voting by SWING, at most 3 times.
    function _maybeExtend(Proposal storage p, bytes32 id, bool lead0, bool q0) internal virtual {
        uint256 sw = times[GovTypes.SWING];
        if (block.timestamp + sw >= p.voteEnd && p.ext < 3 && (lead0 != (p.forV > p.againstV) || (!q0 && _quorate(p)))) {
            p.ext++;
            p.voteEnd += uint64(sw);
            emit Extended(id, p.voteEnd);
        }
    }

    /// @dev RT1-11: the quorum denominator counts only stake that was already there one stake age before the snapshot
    /// (the lower of the totals at snap - stakeAge and at snap), so parked fresh, zero-power stake cannot inflate it.
    function _total(uint256 snap) internal view returns (uint256 t) {
        uint256 age = times[GovTypes.STAKE_AGE];
        t = snapshot.totalAt(snap);
        if (snap >= age) {
            uint256 t0 = snapshot.totalAt(snap - age);
            if (t0 < t) t = t0;
        }
    }

    function _quorate(Proposal storage p) internal view returns (bool) {
        return (uint256(p.forV) + p.againstV + p.abstainV) * 10_000 >= _total(p.snap) * 1000;
    }

    /// @dev Yes-vote lock (GT-2/RT-05d): a yes voter's stake cannot be unstaked until the proposal has ended.
    function _lockYes(address voter, bytes32 id) internal virtual {
        bytes32[] storage l = _yes[voter];
        for (uint256 i = l.length; i > 0; --i) {
            if (_ended(l[i - 1])) {
                l[i - 1] = l[l.length - 1];
                l.pop();
            }
        }
        l.push(id);
    }

    function voteLocked(address w) external view returns (bool) {
        bytes32[] storage l = _yes[w];
        for (uint256 i; i < l.length; ++i) if (!_ended(l[i])) return true;
        return false;
    }

    // ------------------------------------------------------------------ queue / execute / veto
    function queue(bytes32 id) external nonReentrant {
        Proposal storage p = _p[id];
        State s = state(id);
        require(s == State.Succeeded || (s == State.Failed && p.failedOnce && p.eta != 0), "not queueable");
        if (s == State.Succeeded) require(p.cls == GovTypes.F || _reviewGate(id), "review quorum not met");
        else timelock.cancel(id);
        uint256 delay = times[GovTypes.TL_T0 + p.tier];
        p.status = State.Queued;
        p.eta = uint64(block.timestamp + delay);
        timelock.queue(id, delay, p.batch);
        emit Queued(id, p.eta);
    }

    /// @dev RT-04a: S, R and G proposals need the reviewer quorum (>= 3 passes, >= 2 tool families).
    function _reviewGate(bytes32 id) internal view virtual returns (bool) {
        return book.reviewOk(id);
    }

    /// @dev RT-07b layer 1 (the Timelock checks the same eta again as layer 2).
    function _etaGate(Proposal storage p) internal view virtual {
        require(block.timestamp >= p.eta, "timelock");
    }

    function execute(bytes32 id, address[] calldata targets, bytes[] calldata datas) external nonReentrant {
        Proposal storage p = _p[id];
        require(state(id) == State.Queued, "not queued");
        _etaGate(p);
        require(keccak256(abi.encode(targets, datas)) == p.batch, "batch");
        executing = id;
        uint256 g0 = gasleft();
        try timelock.execute(id, targets, datas) {
            p.status = State.Executed;
            p.doneAt = uint64(block.timestamp);
            emit Executed(id);
            _settle(id);
        } catch (bytes memory r) {
            // RT1-14: an inner call that ran out of the gas this caller supplied (63/64 rule, or the timelock's per-action
            // gas floor) is not a real failure: revert instead of marking Failed / Expired, so a low-gas call can never
            // kill an approved batch.
            require(gasleft() > g0 / 63 && keccak256(r) != keccak256(abi.encodeWithSignature("Error(string)", "timelock: low gas")), "execute: out of gas");
            bool fin = p.failedOnce;
            p.status = fin ? State.Expired : State.Failed;
            p.failedOnce = true;
            if (fin) {
                timelock.cancel(id);
                _settle(id);
            }
            emit ExecutionFailed(id, fin);
        }
        executing = 0;
    }

    /// @notice G-10: a bounty hunter's proof was confirmed by reviewers: voting runs 3 days longer (testnet profile: 5 minutes), once.
    /// The proposal is already Challenged (a reviewer revealed a fail with evidence), so the next stricter class applies.
    function extendForHunt(bytes32 id) external {
        require(msg.sender == address(book), "not book");
        Proposal storage p = _p[id];
        if (p.hunted || p.status != State.None || block.timestamp >= p.voteEnd) return; // never reverts: reveal must not fail
        p.hunted = true;
        p.voteEnd += uint64(testnet ? 5 minutes : 3 days);
        emit HuntExtended(id, p.voteEnd);
    }

    /// @notice RT1-12: a reviewer fail revealed in the last SWING extends voting by SWING (shares the late-swing limit of 3).
    function extendLate(bytes32 id) external {
        require(msg.sender == address(book), "not book");
        Proposal storage p = _p[id];
        uint256 sw = times[GovTypes.SWING];
        if (p.status != State.None || p.ext >= 3 || block.timestamp >= p.voteEnd || block.timestamp + sw < p.voteEnd) return;
        p.ext++;
        p.voteEnd += uint64(sw);
        emit Extended(id, p.voteEnd);
    }

    /// @dev RT-11c: the guardian vetoes only, only until its immutable expiry.
    function _guardianGate() internal view virtual {
        require(msg.sender == guardian && guardianActive(), "not guardian");
    }

    function veto(bytes32 id) external {
        _guardianGate();
        require(state(id) == State.Queued, "not queued");
        _p[id].status = State.Vetoed;
        timelock.cancel(id);
        _settle(id);
        emit Vetoed(id);
    }

    function renounce() external {
        require(msg.sender == guardian && guardian != address(0), "not guardian");
        guardian = address(0);
        emit GuardianRenounced();
    }

    function cancelCanary(bytes32 id) external {
        require(msg.sender == address(book), "not book");
        State s = state(id);
        require(s == State.Review || s == State.Voting || s == State.Succeeded, "too late");
        _p[id].status = State.Canceled;
        _settle(id);
    }

    function applyFlag(bytes32 target, address flagger) external {
        require(msg.sender == address(timelock), "not timelock");
        Proposal storage t = _p[target];
        require(t.status == State.Executed && !t.bondPaid, "not flaggable");
        t.status = State.Flagged;
        t.bondPaid = true;
        uint256 half = t.bond / 2;
        token.safeTransfer(flagger, half);
        token.safeTransfer(tip, t.bond - half);
        book.slashPassers(target, flagger);
        IReleaseGov(releases).revokeByFlag(target);
        emit Flagged(target, executing);
        emit BondPaid(target, flagger, half, tip, t.bond - half);
    }

    // ------------------------------------------------------------------ settlement and bonds (design 4.4)
    function settle(bytes32 id) external {
        require(_ended(id), "not ended");
        _settle(id);
    }

    function _settle(bytes32 id) private {
        Proposal storage p = _p[id];
        if (p.settled) return;
        p.settled = true;
        if (!p.free) {
            openCount[p.cls]--;
            bytes32[] storage l = _live[p.cls];
            for (uint256 i; i < l.length; ++i)
                if (l[i] == id) {
                    l[i] = l[l.length - 1];
                    l.pop();
                    break;
                }
        }
        if (openOf[p.proposer][p.cls] == id) delete openOf[p.proposer][p.cls];
        if (state(id) == State.Defeated) {
            uint256 cd = block.timestamp + times[GovTypes.COOLDOWN];
            blockedUntil[p.batch] = cd;
            // A2-01a/A3-06: any defeat blocks its proposer for the class for COOLDOWN (no same-block re-open)
            if (p.cls != GovTypes.F) proposerUntil[p.proposer][p.cls] = cd;
        }
    }

    /// @dev A2-08: settle every ended proposal of the class first, so caps and bond scaling count live proposals only.
    function _prune(uint8 cls) private {
        bytes32[] storage l = _live[cls];
        for (uint256 i = l.length; i > 0; --i) if (_ended(l[i - 1])) _settle(l[i - 1]);
    }

    /// @dev Turnout reached the quorum of the proposal's class (S 10 %, R/F 20 %, G 30 %).
    function _classQuorum(Proposal storage p) private view returns (bool) {
        uint256 q = p.cls == GovTypes.S ? 1000 : p.cls == GovTypes.G ? 3000 : 2000;
        return (uint256(p.forV) + p.againstV + p.abstainV) * 10_000 >= _total(p.snap) * q;
    }

    function claimBond(bytes32 id) external virtual nonReentrant {
        Proposal storage p = _p[id];
        State s = state(id);
        require(!p.bondPaid, "paid");
        require(_ended(id) && s != State.Flagged, "not claimable");
        _settle(id);
        address to = p.proposer;
        uint256 toTip;
        if (s == State.Executed && p.cls != GovTypes.F) {
            require(block.timestamp > p.doneAt + times[GovTypes.FLAG_WINDOW], "flag window");
            require(flagOf[id] == 0 || _ended(flagOf[id]), "flag open");
        } else if (s == State.Defeated) {
            if (p.cls == GovTypes.F) to = _p[p.target].proposer; // false flag: bond to the flagged proposer
            else {
                // Spam (turnout below the class quorum (A2-01a), every reviewer failed it, or it never reached the review quorum) loses half; RT1-06: a
                // proposer that also voted against its own unreviewed proposal squatted a slot and loses the whole bond.
                // RT2-01: a confirmed hunt no longer moves the proposer's bond; the hunter's reward is the fee bounty only.
                bool ok = book.reviewOk(id);
                if (!ok && voted[id][p.proposer] == 1) toTip = p.bond;
                // A3-06: support-based (S and G): a defeat with yes below 40% of the yes+no votes also loses half (narrow fails do not)
                // A4-04: abstain is left out of the 40% denominator, so abstaining cannot push an honest proposer under the floor
                else if (!ok || !_classQuorum(p) || book.allFailed(id) || p.cls != GovTypes.R && uint256(p.forV) * 5 < (uint256(p.forV) + p.againstV) * 2) toTip = p.bond / 2;
            }
        }
        p.bondPaid = true;
        if (toTip != 0) token.safeTransfer(tip, toTip);
        if (p.bond > toTip) token.safeTransfer(to, p.bond - toTip);
        emit BondPaid(id, to, p.bond - toTip, tip, toTip);
    }

    function _recover(bytes32 h, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        return ecrecover(h, v, r, s);
    }
}
