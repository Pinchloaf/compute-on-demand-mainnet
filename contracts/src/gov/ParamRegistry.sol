// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./IGovCore.sol";

/// @title ParamRegistry - the only owner of the core contracts under governance (lane G, design 2.3).
/// @notice Exposes typed, bounded setters only. Each parameter has a hard min/max, a step limit and a timelock tier
/// fixed in this bytecode. Unlisted owner powers (transferOwnership of a core contract to anyone but the next
/// ParamRegistry, setSlasher, setAppeals, setWriter after wiring, setSnapshot) are not reachable. Governs several
/// contract sets (V1 and endorsed V2+) by set id; set 0 is the constructor set.
contract ParamRegistry {
    // parameter ids
    uint8 public constant TIP_BPS = 0;
    uint8 public constant TIP_RECIPIENT = 1;
    uint8 public constant DISPUTE_WINDOW = 2;
    uint8 public constant VERIFY_WINDOW = 3;
    uint8 public constant CLAIM_WINDOW = 4;
    uint8 public constant COOLDOWN = 5;
    uint8 public constant BOND_BPS = 6;
    uint8 public constant BOND_MIN = 7;
    uint8 public constant VERIFIER_SHARE = 8;
    uint8 public constant MAX_ATTEMPTS = 9;
    uint8 public constant REPEAT_LOSSES = 10;
    uint8 public constant APPEAL_WINDOW = 11;
    uint8 public constant MIN_VERIFIERS = 12;
    uint8 public constant PROVIDER_DISPUTE_STAKE = 13;
    uint8 public constant MIN_DISPUTABLE = 14;
    uint8 public constant MAX_JOB = 15;
    uint8 public constant MAX_HOLD = 16;
    uint8 public constant MAX_BALANCE = 17;
    uint8 public constant MIN_STAKE = 18;
    uint8 public constant VERIFIER_STAKE = 19;
    uint8 public constant UNBONDING = 20;
    uint8 public constant VERIFIER_MIN_AGE = 21;
    uint8 public constant MAX_STAKE = 22;
    uint8 public constant SENTINEL = 23;
    uint8 public constant ARBITER = 24;
    uint8 public constant SEQUENCER_FEED = 25;
    uint8 public constant NPARAMS = 26;

    // rule kinds
    uint8 internal constant K_ABS = 1; // +- step
    uint8 internal constant K_REL = 2; // x2 or /2 (from 0: up to step)
    uint8 internal constant K_CAP = 3; // raise <= x2 and RAISE_INTERVAL apart, lower to anything > 0
    uint8 internal constant K_DELAY = 4; // safety delay: raise freely up to max, lower at most /2
    uint8 internal constant K_ADDR = 5;

    // GD4 placeholder ceilings (10x the launch caps); lifting them = a new ParamRegistry through class G
    uint256 public constant CEIL_JOB = 500e6;
    uint256 public constant CEIL_HOLD = 500e6;
    uint256 public constant CEIL_BALANCE = 100_000e6;
    uint256 public constant CEIL_STAKE = 1_000e6;
    uint256 public constant PAUSE_MAX = 72 hours;
    uint256 public constant PAUSE_COOLDOWN = 7 days; // RT1-09: no sentinel re-pause until 7 d after the last pause ended
    uint256 public constant HANDOVER_DELAY = 14 days; // RT5-01: an approved hand-over waits this long (testnet: 5 min)

    struct Set {
        IEscrowGov escrow;
        IRegistryGov registry;
        IReputationGov reputation;
        IAppealsGov appeals;
    }

    struct Rule {
        uint8 kind;
        uint256 min;
        uint256 max;
        uint256 step;
        uint8 tierUp;
        uint8 tierDown;
    }

    bool public immutable testnet;
    address public admin; // deployer until bootstrap()
    address public timelock;
    address public governor; // time source (RAISE_INTERVAL)
    ISnapshotGov public snapshot;
    IReleaseGov public releases;
    address public sentinel; // pause-only, 72 h
    uint256 public pausedAt;
    uint256 public lastPause; // RT1-09
    address public pendingNext; // RT5-01
    uint256 public handOverAt;
    Set[] internal _sets;
    mapping(address => bool) public knownRegistry;
    mapping(uint256 => mapping(uint8 => uint256)) public lastRaise;

    event SetAdded(uint256 indexed setId, address escrow, address registry, address reputation, address appeals);
    event ParamSet(uint256 indexed setId, uint8 indexed param, uint256 oldValue, uint256 newValue);
    event Paused(address by, uint256 at);
    event Unpaused(address by);
    event HandedOver(address next);
    event HandOverScheduled(address next, uint256 at);

    constructor(bool testnet_) {
        require(!(testnet_ && block.chainid == 8453), "testnet profile on mainnet");
        testnet = testnet_;
        admin = msg.sender;
    }

    function bootstrap(address timelock_, address governor_, address snapshot_, address releases_, address sentinel_, address[4] calldata set0) external {
        require(msg.sender == admin && timelock_ != address(0), "bootstrap");
        timelock = timelock_;
        governor = governor_;
        snapshot = ISnapshotGov(snapshot_);
        releases = IReleaseGov(releases_);
        sentinel = sentinel_;
        admin = address(0);
        _push(set0);
    }

    modifier onlyTimelock() {
        require(msg.sender == timelock, "not timelock");
        _;
    }

    function setCount() external view returns (uint256) {
        return _sets.length;
    }

    function sets(uint256 i) external view returns (address, address, address, address) {
        Set storage s = _sets[i];
        return (address(s.escrow), address(s.registry), address(s.reputation), address(s.appeals));
    }

    function _push(address[4] memory a) private {
        require(!knownRegistry[a[1]], "known set");
        knownRegistry[a[1]] = true;
        _sets.push(Set(IEscrowGov(a[0]), IRegistryGov(a[1]), IReputationGov(a[2]), IAppealsGov(a[3])));
        emit SetAdded(_sets.length - 1, a[0], a[1], a[2], a[3]);
    }

    /// @notice Accept ownership of a set's contracts (the Safe or the deployer called transferOwnership to us).
    function adopt(uint256 setId) external {
        Set storage s = _sets[setId];
        ICoreOwned[3] memory c = [ICoreOwned(address(s.escrow)), ICoreOwned(address(s.registry)), ICoreOwned(address(s.reputation))];
        for (uint256 i; i < 3; ++i) if (c[i].pendingOwner() == address(this)) c[i].acceptOwnership();
        // A2-11: a pauser key set before governance (or by the previous owner) never survives the adoption; nothing in
        // governance can set one again (the ParamRegistry sentinel with its 72 h expiry and cooldown is the only pauser)
        if (s.escrow.owner() == address(this)) s.escrow.setPauser(address(0));
        if (s.registry.owner() == address(this)) s.registry.setPauser(address(0));
    }

    /// @notice Add a contract set deployed by ReleaseRegistry.deployEndorsed (GD5 option A: its own registry) and
    /// wire it with the values bound into its endorsement (wiringHash). Anyone may call; nothing here is a choice.
    function addSet(address[4] calldata a, uint256[4] calldata w) external {
        for (uint256 i; i < 4; ++i) require(releases.isUsable(a[i]), "not an endorsed deployment");
        uint256 idx = releases.entryOf(a[0]);
        require(releases.entryOf(a[1]) == idx && releases.entryOf(a[2]) == idx && releases.entryOf(a[3]) == idx, "mixed sets");
        require(keccak256(abi.encode(a, w)) == releases.wiringHash(idx), "wiring not endorsed");
        require(IAppealsGov(a[3]).escrow() == a[0] && IEscrowGov(a[0]).registry() == a[1], "set links");
        require(ICoreOwned(a[0]).owner() == address(this) && ICoreOwned(a[1]).owner() == address(this) && ICoreOwned(a[2]).owner() == address(this), "owner");
        // w = [minStake, unbondingPeriod, verifierStake, verifierMinAge], checked against the same bounds
        _check(UNBONDING, w[1]);
        _check(VERIFIER_MIN_AGE, w[3]);
        _check(VERIFIER_STAKE, w[2]);
        IRegistryGov r = IRegistryGov(a[1]);
        r.setAppeals(a[3]);
        r.setParams(w[0], w[1], a[0]);
        IReputationGov(a[2]).setWriter(a[0]);
        r.setVerifierParams(w[2], w[3]);
        r.setSnapshot(address(snapshot));
        snapshot.addRegistry(a[1]);
        IEscrowGov(a[0]).setSequencerFeed(_sets[0].escrow.sequencerFeed());
        _push(a);
        _cross(_sets.length - 1);
    }

    /// @notice A2-04/A3-01: unwire a later set's registry from StakeSnapshot: it stops adding voting power and its recorded
    /// stake becomes purgeable. Anyone may do it only after a passed flag against THAT release (status FLAGGED); after a
    /// plain revoke (or code change) it takes a class G vote (timelock).
    function unwire(address reg) external {
        require(reg != address(_sets[0].registry) && !releases.isUsable(reg), "usable");
        (, uint8 st, ) = releases.releaseOf(reg);
        require(st == 3 || msg.sender == timelock, "flag or G vote");
        snapshot.removeRegistry(reg);
    }

    /// @notice A3-03: anyone ends a wired registry's probation once its release has passed the full flag window plus TL_T1
    /// unflagged (and any flag opened against it has ended without passing). Until then its stake is not voting power.
    function activate(address reg) external {
        require(releases.isUsable(reg), "not usable");
        (bytes32 pid, , ) = releases.releaseOf(reg);
        require(IGovernorTimes(governor).flagSettled(pid), "flag window");
        snapshot.activate(reg);
    }

    // ------------------------------------------------------------------ rules (hard bounds, in bytecode)
    function rule(uint8 p) public view returns (Rule memory r) {
        uint256 tf = testnet ? 5 minutes : 1 hours; // window floor
        if (p == TIP_BPS) return Rule(K_ABS, 50, 500, 50, 1, 1);
        if (p == TIP_RECIPIENT) return Rule(K_ADDR, 0, 0, 0, 3, 3); // RT1-08: money destination = class G, 14 d tier
        if (p == DISPUTE_WINDOW || p == VERIFY_WINDOW || p == APPEAL_WINDOW) return Rule(K_REL, tf, 7 days, 0, 1, 1);
        if (p == CLAIM_WINDOW) return Rule(K_REL, 1 hours, 7 days, 0, 1, 1);
        if (p == COOLDOWN) return Rule(K_REL, 0, 7 days, 1 hours, 1, 1);
        if (p == BOND_BPS) return Rule(K_ABS, 500, 3000, 500, 2, 2);
        if (p == BOND_MIN) return Rule(K_REL, 0, 5e6, 100_000, 2, 2);
        if (p == VERIFIER_SHARE) return Rule(K_ABS, 1000, 5000, 500, 2, 2);
        if (p == MAX_ATTEMPTS) return Rule(K_ABS, 2, 5, 1, 2, 2);
        if (p == REPEAT_LOSSES) return Rule(K_ABS, 1, 5, 1, 2, 2);
        if (p == MIN_VERIFIERS) return Rule(K_ABS, 3, 15, 1, 2, 2);
        if (p == PROVIDER_DISPUTE_STAKE) return Rule(K_REL, 5_000, 25e6, 0, 1, 1);
        if (p == MIN_DISPUTABLE) return Rule(K_REL, 1, 100e6, 0, 1, 1);
        if (p == MAX_JOB) return Rule(K_CAP, 1, CEIL_JOB, 0, 2, 0);
        if (p == MAX_HOLD) return Rule(K_CAP, 1, CEIL_HOLD, 0, 2, 0);
        if (p == MAX_BALANCE) return Rule(K_CAP, 1, CEIL_BALANCE, 0, 2, 0);
        if (p == MIN_STAKE) return Rule(K_REL, 0, CEIL_STAKE, 100_000, 2, 2);
        if (p == VERIFIER_STAKE) return Rule(K_REL, 5_000, CEIL_STAKE, 0, 2, 2);
        if (p == UNBONDING) return Rule(K_ABS, testnet ? 1 days : 7 days, 60 days, 7 days, 2, 2);
        if (p == VERIFIER_MIN_AGE) return Rule(K_DELAY, testnet ? 5 minutes : 1 days, 30 days, 0, 2, 2);
        if (p == MAX_STAKE) return Rule(K_REL, 5_000, CEIL_STAKE, 0, 2, 2);
        if (p == SENTINEL) return Rule(K_ADDR, 0, 0, 0, 3, 3); // RT1-08: pause / halt power = class G
        if (p == ARBITER || p == SEQUENCER_FEED) return Rule(K_ADDR, 0, 0, 0, 3, 3);
        revert("no such parameter");
    }

    function _check(uint8 p, uint256 v) private view {
        Rule memory r = rule(p);
        require(v >= r.min && v <= r.max, "out of bounds");
    }

    /// @notice Class and timelock tier of an action on this contract (the Governor calls this at propose time).
    function classOf(bytes calldata data) external view returns (uint8 cls, uint8 tier) {
        bytes4 sel = bytes4(data[:4]);
        if (sel == this.set.selector) {
            (uint256 setId, uint8 p, uint256 v) = abi.decode(data[4:], (uint256, uint8, uint256));
            Rule memory r = rule(p);
            require(v != get(setId, p), "no-op"); // A2-01a: a no-op change cannot hold a slot
            // RT1-08: every address parameter (tip recipient, sentinel, arbiter, sequencer feed) is class G, except removing the arbiter
            if (r.kind == K_ADDR) return (p == ARBITER && v == 0 ? GovTypes.S : GovTypes.G, r.tierUp);
            _boundsGate(r, v); // refuse out-of-bounds proposals at propose time already (execution re-checks all)
            uint256 cur = get(setId, p);
            require(_stepOk(r, cur, v), "step"); // RT1-07: refuse over-step proposals at propose time (execution re-checks)
            return (GovTypes.S, v >= cur ? r.tierUp : r.tierDown);
        }
        if (sel == this.endLaunchGuard.selector) return (GovTypes.S, 1);
        if (sel == this.extendPause.selector || sel == this.unpause.selector) return (GovTypes.S, 0);
        if (sel == this.handOver.selector || sel == this.unwire.selector) return (GovTypes.G, 3);
        revert("unknown action");
    }

    function get(uint256 setId, uint8 p) public view returns (uint256) {
        Set storage s = _sets[setId];
        IEscrowGov e = s.escrow;
        IRegistryGov g = s.registry;
        if (p == TIP_BPS) return e.tipBps();
        if (p == TIP_RECIPIENT) return uint160(e.tipRecipient());
        if (p == DISPUTE_WINDOW) return e.disputeWindow();
        if (p == VERIFY_WINDOW) return e.verifyWindow();
        if (p == CLAIM_WINDOW) return e.claimWindow();
        if (p == COOLDOWN) return e.challengeCooldown();
        if (p == BOND_BPS) return e.challengeBondBps();
        if (p == BOND_MIN) return e.challengeBondMin();
        if (p == VERIFIER_SHARE) return e.verifierShareBps();
        if (p == MAX_ATTEMPTS) return e.maxVerifierAttempts();
        if (p == REPEAT_LOSSES) return e.repeatOffenderLosses();
        if (p == APPEAL_WINDOW) return e.appealWindow();
        if (p == MIN_VERIFIERS) return e.minDisputeVerifiers();
        if (p == PROVIDER_DISPUTE_STAKE) return e.providerDisputeStake();
        if (p == MIN_DISPUTABLE) return e.minDisputableAmount();
        if (p == MAX_JOB) return e.maxJobAmount();
        if (p == MAX_HOLD) return e.maxSessionHold();
        if (p == MAX_BALANCE) return e.maxEscrowBalance();
        if (p == MIN_STAKE) return g.minStake();
        if (p == VERIFIER_STAKE) return g.verifierStake();
        if (p == UNBONDING) return g.unbondingPeriod();
        if (p == VERIFIER_MIN_AGE) return g.verifierMinAge();
        if (p == MAX_STAKE) return g.maxStakePerWallet();
        if (p == SENTINEL) return uint160(sentinel);
        if (p == ARBITER) return uint160(e.arbiter());
        if (p == SEQUENCER_FEED) return uint160(e.sequencerFeed());
        revert("no such parameter");
    }

    /// @notice The one governed setter: one parameter of one set, inside its rule.
    function set(uint256 setId, uint8 p, uint256 v) external onlyTimelock {
        Rule memory r = rule(p);
        uint256 cur = get(setId, p);
        if (r.kind == K_ADDR) {
            require(v <= type(uint160).max, "address");
            require(p == ARBITER || p == SEQUENCER_FEED || v != 0, "address(0)");
            if (p == SEQUENCER_FEED && v != 0) _feedGate(address(uint160(v)));
        } else {
            _boundsGate(r, v);
            _stepGate(setId, p, r, cur, v);
            // A5-04: the direction is judged again at execution. A change classified as a decrease (short tier) that has
            // become a raise because a parallel proposal executed first must not run on the shorter delay.
            require((v >= cur ? r.tierUp : r.tierDown) <= IGovernorTimes(governor).execTier(), "tier");
        }
        _apply(setId, p, v);
        _cross(setId);
        emit ParamSet(setId, p, cur, v);
    }

    /// @dev RT-07c layer 1: hard min/max in bytecode.
    function _boundsGate(Rule memory r, uint256 v) internal view virtual {
        require(v >= r.min && v <= r.max, "out of bounds");
    }

    /// @dev RT-07c layer 2: step and raise-interval limits.
    function _stepGate(uint256 setId, uint8 p, Rule memory r, uint256 cur, uint256 v) internal virtual {
        require(_stepOk(r, cur, v), "step");
        if (r.kind == K_CAP && v > cur) {
            require(block.timestamp >= lastRaise[setId][p] + IGovernorTimes(governor).times(GovTypes.RAISE_INTERVAL), "raise interval");
            lastRaise[setId][p] = block.timestamp;
        }
    }

    /// @dev Pure step rule. RT1-07: a cap (K_CAP) is lowered at most /2 per vote, like every other kind.
    function _stepOk(Rule memory r, uint256 cur, uint256 v) internal pure returns (bool) {
        if (r.kind == K_ABS) return v <= cur + r.step && v + r.step >= cur;
        if (r.kind == K_REL) return v <= (cur == 0 ? r.step : cur * 2) && v * 2 >= cur;
        if (r.kind == K_DELAY) return v * 2 >= cur;
        if (r.kind == K_CAP) return v <= cur * 2 && v * 2 >= cur;
        return true;
    }

    /// @dev GT-11 cross-parameter checks: verifiers are paid enough to show up (bond x share >= 1% of a job) and a
    /// verifier's cover keeps pace with the largest job (cover x 20 >= per-job cap, the C-01 break-even floor).
    function _cross(uint256 setId) internal view virtual {
        Set storage s = _sets[setId];
        require(s.escrow.challengeBondBps() * s.escrow.verifierShareBps() >= 1e6, "fee floor");
        require(s.registry.verifierStake() * 20 >= s.escrow.maxJobAmount(), "cover below job cap");
    }

    function _apply(uint256 setId, uint8 p, uint256 v) private {
        Set storage s = _sets[setId];
        IEscrowGov e = s.escrow;
        IRegistryGov g = s.registry;
        if (p == TIP_BPS) e.setTip(e.tipRecipient(), uint16(v));
        else if (p == TIP_RECIPIENT) e.setTip(address(uint160(v)), uint16(e.tipBps()));
        else if (p >= DISPUTE_WINDOW && p <= COOLDOWN) {
            uint64[4] memory w = [uint64(e.disputeWindow()), uint64(e.verifyWindow()), uint64(e.claimWindow()), uint64(e.challengeCooldown())];
            w[p - DISPUTE_WINDOW] = uint64(v);
            e.setWindows(w[0], w[1], w[2], w[3]);
        } else if (p >= BOND_BPS && p <= REPEAT_LOSSES) {
            uint256[5] memory c = [e.challengeBondBps(), e.challengeBondMin(), e.verifierShareBps(), e.maxVerifierAttempts(), e.repeatOffenderLosses()];
            c[p - BOND_BPS] = v;
            e.setChallengeParams(uint16(c[0]), uint128(c[1]), uint16(c[2]), uint8(c[3]), uint8(c[4]));
        } else if (p == APPEAL_WINDOW) e.setDisputeParams(uint64(v), uint8(e.minDisputeVerifiers()));
        else if (p == MIN_VERIFIERS) e.setDisputeParams(uint64(e.appealWindow()), uint8(v));
        else if (p == PROVIDER_DISPUTE_STAKE) e.setProviderDisputeStake(v);
        else if (p == MIN_DISPUTABLE) e.setMinDisputableAmount(v);
        else if (p >= MAX_JOB && p <= MAX_BALANCE) {
            uint256[3] memory l = [e.maxJobAmount(), e.maxSessionHold(), e.maxEscrowBalance()];
            l[p - MAX_JOB] = v;
            e.setLimits(l[0], l[1], l[2]);
        } else if (p == MIN_STAKE) g.setParams(v, g.unbondingPeriod(), g.slasher());
        else if (p == UNBONDING) g.setParams(g.minStake(), v, g.slasher());
        else if (p == VERIFIER_STAKE) g.setVerifierParams(v, g.verifierMinAge());
        else if (p == VERIFIER_MIN_AGE) g.setVerifierParams(g.verifierStake(), v);
        else if (p == MAX_STAKE) g.setMaxStake(v);
        else if (p == SENTINEL) sentinel = address(uint160(v));
        else if (p == ARBITER) e.setArbiter(address(uint160(v)));
        else e.setSequencerFeed(address(uint160(v)));
    }

    /// @dev RT2-03: a new sequencer feed must answer like a Chainlink uptime feed (0 up / 1 down) with a status start that is
    /// not in the future. The escrow also bounds any hold (EscrowBase.MAX_SEQ_HOLD), so even a feed that turns bad later
    /// cannot freeze payouts for ever.
    function _feedGate(address f) private view {
        (, int256 answer, uint256 startedAt,,) = ISeqFeed(f).latestRoundData();
        require((answer == 0 || answer == 1) && startedAt <= block.timestamp, "bad sequencer feed");
    }

    // ------------------------------------------------------------------ launch guard, pause, hand-over
    /// @notice D1 sunset: VerdictAppeals.endLaunchGuard checks escrow.owner(), which is this contract.
    function endLaunchGuard(uint256 setId) external onlyTimelock {
        _sets[setId].appeals.endLaunchGuard();
    }

    /// @notice Sentinel pause of every set (new jobs, sessions and stakes only; payouts keep working). 72 h max.
    function pause() external {
        require(msg.sender == sentinel && sentinel != address(0), "not sentinel");
        // RT1-09: no refresh while paused, and a cooldown after a pause ends (only a vote extends a pause)
        require(pausedAt == 0 && (lastPause == 0 || block.timestamp >= lastPause + _pauseMax() + PAUSE_COOLDOWN), "pause cooldown");
        pausedAt = block.timestamp;
        lastPause = block.timestamp;
        _pauseAll(true);
        emit Paused(msg.sender, block.timestamp);
    }

    function unpauseIfExpired() external {
        require(pausedAt != 0 && block.timestamp >= pausedAt + _pauseMax(), "pause not expired");
        _unpause();
    }

    /// @dev GT-14 / RT-08a: a pause ends by itself after 72 h unless a vote extends it.
    function _pauseMax() internal view virtual returns (uint256) {
        return PAUSE_MAX;
    }

    /// @notice A T0 vote may keep the pause for another 72 h (and only that).
    function extendPause() external onlyTimelock {
        require(pausedAt != 0, "not paused");
        pausedAt = block.timestamp;
        lastPause = block.timestamp; // I8-3: the RT1-09 cooldown runs from the (extended) pause, so it is measured from its end
    }

    function unpause() external onlyTimelock {
        _unpause();
    }

    function _unpause() private {
        pausedAt = 0;
        _pauseAll(false);
        emit Unpaused(msg.sender);
    }

    function _pauseAll(bool p) private {
        for (uint256 i; i < _sets.length; ++i) {
            _sets[i].escrow.setPaused(p);
            _sets[i].registry.setPaused(p);
        }
    }

    /// @notice Class G only (14 d tier): schedule the hand-over of the core contracts to the next ParamRegistry. RT5-01: the
    /// next registry must be an endorsed deployment (ReleaseRegistry.isUsable: built from initcode a class R vote endorsed)
    /// whose hard ceilings are not above this one's, and the hand-over completes only after HANDOVER_DELAY (during which
    /// a flag can revoke the endorsement, which cancels it).
    function handOver(address next) external onlyTimelock {
        require(releases.isUsable(next), "next not endorsed");
        INextParams n = INextParams(next);
        require(n.CEIL_JOB() <= CEIL_JOB && n.CEIL_HOLD() <= CEIL_HOLD && n.CEIL_BALANCE() <= CEIL_BALANCE && n.CEIL_STAKE() <= CEIL_STAKE && n.PAUSE_MAX() <= PAUSE_MAX, "ceilings");
        pendingNext = next;
        handOverAt = block.timestamp + (testnet ? 5 minutes : HANDOVER_DELAY);
        emit HandOverScheduled(next, handOverAt);
    }

    /// @notice Anyone completes a scheduled hand-over after the delay, if the next registry is still endorsed.
    function completeHandOver() external {
        address next = pendingNext;
        require(next != address(0) && block.timestamp >= handOverAt && releases.isUsable(next), "hand-over not ready");
        pendingNext = address(0);
        for (uint256 i; i < _sets.length; ++i) {
            Set storage s = _sets[i];
            s.escrow.transferOwnership(next);
            s.registry.transferOwnership(next);
            s.reputation.transferOwnership(next);
        }
        emit HandedOver(next);
    }
}

interface ISeqFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface INextParams {
    function CEIL_JOB() external view returns (uint256);
    function CEIL_HOLD() external view returns (uint256);
    function CEIL_BALANCE() external view returns (uint256);
    function CEIL_STAKE() external view returns (uint256);
    function PAUSE_MAX() external view returns (uint256);
}
