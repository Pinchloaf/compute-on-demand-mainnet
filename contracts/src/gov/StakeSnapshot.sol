// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IGovLock {
    function voteLocked(address wallet) external view returns (bool);
}

/// @title StakeSnapshot - checkpoints of each wallet's registry stake (lane G voting power, GD1: stake, no token).
/// @notice Every ProviderRegistry wired to it calls record(wallet, newStake) on each stake change. With several
/// endorsed contract sets (GD5 option A) a wallet's power is the sum of its active stake in every wired registry.
/// Only active stake counts (unbonding stake already left the registry's stake), so leaving removes power at once.
contract StakeSnapshot {
    struct Ckpt {
        uint64 t;
        uint96 v; // value from t on (the latest one inside the bucket)
        uint96 lo; // lowest value held at any moment from t until the next checkpoint
    }

    /// @dev Bounded scan of a wallet's checkpoints inside an age window. RT4-02: a wallet's changes are coalesced into one
    /// checkpoint per BUCKET (keeping the lowest value in lo), so nobody (not even a wired registry writing records) can
    /// push a wallet past MAX_SCAN checkpoints inside a window of up to MAX_SCAN x BUCKET (40 days) and zero its weight.
    uint256 public constant MAX_SCAN = 160;
    uint256 public constant BUCKET = 6 hours;
    /// @dev A2-02: the quorum denominator counts each wallet's stake (summed over every registry, so dual staking during a
    /// migration is de-duplicated) capped at the same per-wallet power cap as votes (Governor.POWER_CAP).
    uint256 public constant POWER_CAP = 100e6;

    address public admin; // deployer until bootstrap(), then address(0) for ever
    address public params; // ParamRegistry: may wire registries of later endorsed sets
    address public governor; // vote locks (yes-voters cannot request unstake)
    address[] public registries;
    mapping(address => bool) public isRegistry;
    mapping(address => bool) public removed; // A2-04: unwired registries (their records only ever remove power)
    address public registry0; // the bootstrap registry: never removable
    mapping(address => mapping(address => uint256)) public stakeIn; // registry => wallet => last recorded stake
    /// @dev A3-03: registry => wallet => the part of stakeIn that counts as voting power. A registry wired after genesis is
    /// on probation: its records only set stakeIn until ParamRegistry.activate (its release survived the full flag window
    /// unflagged); then sync() lets each wallet's stake count (and start aging) from that moment.
    mapping(address => mapping(address => uint256)) public counted;
    mapping(address => bool) public active;
    mapping(address => Ckpt[]) internal _w;
    Ckpt[] internal _total;

    event RegistryAdded(address registry);
    event RegistryRemoved(address registry);
    event RegistryActivated(address registry);
    event Recorded(address indexed registry, address indexed wallet, uint256 stake, uint256 power);

    constructor() {
        admin = msg.sender;
    }

    /// @notice One-time wiring by the deployer; afterwards no address has admin rights.
    function bootstrap(address registry0_, address params_, address governor_) external {
        require(msg.sender == admin && params_ != address(0) && governor_ != address(0), "bootstrap");
        params = params_;
        governor = governor_;
        admin = address(0);
        registry0 = registry0_;
        _add(registry0_);
        active[registry0_] = true;
    }

    function addRegistry(address r) external {
        require(msg.sender == params, "not params");
        _add(r);
    }

    /// @notice A2-04/A2-12: ParamRegistry.unwire removes a registry whose release is no longer usable (flagged/revoked).
    /// It can no longer add power; every wallet's stake recorded from it can be purged by anyone (purge), and any later
    /// record() from it purges that wallet. The slot is freed.
    function removeRegistry(address r) external {
        require(msg.sender == params && isRegistry[r] && r != registry0, "remove");
        isRegistry[r] = false;
        removed[r] = true;
        uint256 n = registries.length;
        for (uint256 i; i < n; ++i)
            if (registries[i] == r) {
                registries[i] = registries[n - 1];
                registries.pop();
                break;
            }
        emit RegistryRemoved(r);
    }

    /// @notice A3-03: end a wired registry's probation (ParamRegistry.activate checks the release survived its flag window).
    function activate(address r) external {
        require(msg.sender == params && isRegistry[r] && !active[r], "activate");
        active[r] = true;
        emit RegistryActivated(r);
    }

    /// @notice A3-03: let a wallet's stake in an active registry count (permissionless; needed once for stake recorded
    /// during probation). Its age starts now.
    function sync(address r, address wallet) external {
        require(active[r] && isRegistry[r], "not active");
        _set(r, wallet, stakeIn[r][wallet]);
    }

    /// @notice Drop the stake a removed registry recorded for a wallet (permissionless; the Recorded events list them).
    function purge(address r, address wallet) external {
        require(removed[r], "not removed");
        stakeIn[r][wallet] = 0;
        _set(r, wallet, 0);
    }

    function _add(address r) private {
        require(r != address(0) && !isRegistry[r] && !removed[r] && registries.length < 8, "registry");
        isRegistry[r] = true;
        registries.push(r);
        emit RegistryAdded(r);
    }

    function registryCount() external view returns (uint256) {
        return registries.length;
    }

    /// @notice The registry hook (ProviderRegistry._record): the wallet's new stake in the calling registry.
    /// A removed registry's calls never revert (its stakers can still leave) but only remove that wallet's power.
    function record(address wallet, uint256 newStake) external {
        if (removed[msg.sender]) newStake = 0;
        else require(isRegistry[msg.sender], "not a registry");
        stakeIn[msg.sender][wallet] = newStake;
        _set(msg.sender, wallet, active[msg.sender] ? newStake : 0);
    }

    /// @dev Sets the counted stake. A3-10: an unchanged value pushes no checkpoint.
    function _set(address r, address wallet, uint256 newStake) private {
        uint256 old = counted[r][wallet];
        if (old == newStake) return;
        counted[r][wallet] = newStake;
        uint256 prev = _latest(_w[wallet]);
        uint256 cur = prev + newStake - old;
        _pushW(_w[wallet], cur);
        // A2-02: total of capped per-wallet power
        _push(_total, _latest(_total) + _cap(cur) - _cap(prev));
        emit Recorded(r, wallet, newStake, cur);
    }

    function _cap(uint256 v) private pure returns (uint256) {
        return v > POWER_CAP ? POWER_CAP : v;
    }

    function voteLocked(address wallet) external view returns (bool) {
        return governor != address(0) && IGovLock(governor).voteLocked(wallet);
    }

    function stakeOf(address wallet) external view returns (uint256) {
        return _latest(_w[wallet]);
    }

    function stakeAt(address wallet, uint256 t) public view returns (uint256) {
        return _at(_w[wallet], t);
    }

    /// @notice Sum over wallets of min(stake, POWER_CAP) at t (the quorum denominator).
    function totalAt(uint256 t) external view returns (uint256) {
        return _at(_total, t);
    }

    /// @notice Lowest stake the wallet held at any moment in [from, to] (GT-2: held continuously for the age).
    function minStakeOver(address wallet, uint256 from, uint256 to) public view returns (uint256 m) {
        Ckpt[] storage c = _w[wallet];
        uint256 i = _idx(c, from); // number of checkpoints with t <= from
        if (i == 0) return 0;
        Ckpt storage k0 = c[i - 1];
        // inside the checkpoint's own bucket the lowest value counts; after the bucket only the last value was held
        m = k0.t / BUCKET == from / BUCKET ? k0.lo : k0.v;
        if (m == 0) return 0;
        uint256 n;
        for (; i < c.length && c[i].t <= to; ++i) {
            if (++n > MAX_SCAN) return 0;
            if (c[i].lo < m) m = c[i].lo;
            if (m == 0) return 0;
        }
    }

    function _latest(Ckpt[] storage c) private view returns (uint256) {
        return c.length == 0 ? 0 : c[c.length - 1].v;
    }

    function _push(Ckpt[] storage c, uint256 v) private {
        uint64 t = uint64(block.timestamp);
        if (c.length != 0 && c[c.length - 1].t == t) {
            c[c.length - 1].v = uint96(v);
            c[c.length - 1].lo = uint96(v);
        } else c.push(Ckpt(t, uint96(v), uint96(v)));
    }

    /// @dev Per-wallet push: a change inside the same BUCKET as the last checkpoint updates it (v = new value, lo = the lowest).
    function _pushW(Ckpt[] storage c, uint256 v) private {
        require(v <= type(uint96).max, "stake");
        uint256 n = c.length;
        if (n != 0 && c[n - 1].t / BUCKET == block.timestamp / BUCKET) {
            Ckpt storage k = c[n - 1];
            k.v = uint96(v);
            if (v < k.lo) k.lo = uint96(v);
        } else c.push(Ckpt(uint64(block.timestamp), uint96(v), uint96(v)));
    }

    function _at(Ckpt[] storage c, uint256 t) private view returns (uint256) {
        uint256 i = _idx(c, t);
        return i == 0 ? 0 : c[i - 1].v;
    }

    /// @dev Count of checkpoints with time <= t (binary search).
    function _idx(Ckpt[] storage c, uint256 t) private view returns (uint256 lo) {
        uint256 hi = c.length;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (c[mid].t <= t) lo = mid + 1;
            else hi = mid;
        }
    }
}
