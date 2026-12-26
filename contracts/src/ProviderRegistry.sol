// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer} from "./IERC20.sol";
import {Owned} from "./Owned.sol";

/// @dev The escrow (slasher) reports whether a verifier draw could be pending.
interface IDrawState {
    function pendingDraws() external view returns (uint256);
    function lastSeedBlock() external view returns (uint256);
}

/// @dev Lane G governance (docs/governance-design.md section 2.2): StakeSnapshot keeps checkpoints of each wallet's
/// stake (voting power) and can vote-lock a wallet's stake while its yes-vote is pending.
interface IStakeSnapshot {
    function record(address wallet, uint256 newStake) external;
    function voteLocked(address wallet) external view returns (bool);
}

/// @title ProviderRegistry - minimal on-chain anchor for the P2P network.
/// @notice Stores only wallet <-> libp2p peer id, an optional USDC stake and a short metadata
/// pointer. Live offers, prices and availability flow over gossipsub/DHT, not on-chain.
/// The stake (minStake, 0 by default) makes Sybil spam cost money and can be slashed by the
/// escrow contract after a lost dispute.
interface IPeerKeyVerifier {
    function verify(bytes32 k, bytes32 r, bytes32 s, bytes32 m) external pure returns (bool);
}

contract ProviderRegistry is Owned {
    using SafeTransfer for IERC20;

    struct Provider {
        bytes peerId; // libp2p peer id (multihash bytes)
        string meta; // short pointer/JSON with static info (e.g. "gpu:12gb;llm;host"), optional
        uint128 stake;
        uint128 unbonding;
        uint64 unbondingReadyAt;
        uint64 registeredAt;
        bool active;
        uint256 capsMask; // capability bits (see CAP_* in node/src/chain.js); used to pick dispute verifiers
    }

    IERC20 public immutable token;
    uint256 public minStake;
    uint256 public unbondingPeriod = 7 days;
    address public slasher; // JobEscrow (set once: the owner can never re-point it at itself)
    /// @notice VerdictAppeals (set once): may release and slash a verifier's locked cover after an appeal (F-3).
    address public appeals;

    // Dispute-verifier pool (security fix): only wallets with a slashable deposit >= verifierStake
    // can be picked to judge a challenge, and only after verifierMinAge of unchanged eligibility
    // (stake/caps/active), so Sybils cannot be minted - or re-shaped - after seeing a challenge.
    uint256 public verifierStake = 5e6; // 5 USDC
    /// @notice Floor for verifierStake (0.005 USDC). Keeps the pool from ever being free to join (a stake of 0
    /// admits unlimited zero-cost Sybil verifiers); low enough for the testnet value.
    uint256 public constant MIN_VERIFIER_STAKE = 5_000;
    /// @notice Launch limit: most stake one wallet may hold (owner can raise it). Unstake/withdraw are never limited.
    uint256 public maxStakePerWallet = 100e6; // 100 USDC
    /// @notice Emergency stop for new registrations and new stake (unstake, withdraw, slash keep working).
    bool public paused;
    address public pauser; // may pause, not unpause
    uint256 public verifierMinAge = 1 days;
    address[] public verifierPool;
    mapping(address => uint256) internal _poolIndex; // 1-based
    mapping(address => uint64) public verifierSince; // 0 = not eligible
    /// @notice Live pool members (staked, active, in the pool) per capability bit (outside audit #9: lets the
    /// escrow know whether a verifier exists beyond the slots it can afford to scan).
    mapping(uint8 => uint256) public verifierCount;
    mapping(address => uint256) internal _countedMask; // caps of `w` currently included in verifierCount

    /// @notice Stake the escrow has locked (external review F-1/F-3, 2026-12-03): a provider's dispute deposit
    /// for each open disputable job, and a verifier's cover while its verdict can be appealed. Locked stake
    /// can be slashed but not unstaked, so neither side can withdraw after taking on the obligation.
    mapping(address => uint256) public locked;

    mapping(address => Provider) internal _providers;
    mapping(bytes32 => address) public walletOfPeer; // keccak256(peerId) => wallet
    /// @notice RT4-01: the wallet in walletOfPeer proved it holds the peer's Ed25519 key (bindPeer). A proven binding can
    /// only be replaced by another proof; an unproven claim (register / updatePeer) is evicted by the key holder's proof.
    mapping(bytes32 => bool) public peerProven;
    /// @notice RT4-01: PeerKeyVerifier (Ed25519), set once by the owner.
    address public peerVerifier;
    address[] public providerList;

    event Registered(address indexed wallet, bytes peerId, string meta, uint256 stake);
    event PeerUpdated(address indexed wallet, bytes peerId, string meta);
    event Deactivated(address indexed wallet);
    event StakeAdded(address indexed wallet, uint256 amount);
    event UnstakeRequested(address indexed wallet, uint256 amount, uint256 readyAt);
    event StakeWithdrawn(address indexed wallet, uint256 amount);
    event Slashed(address indexed wallet, uint256 amount, address to);
    event Locked(address indexed wallet, uint256 amount, uint256 total);
    event AppealsSet(address appeals);
    event ParamsSet(uint256 minStake, uint256 unbondingPeriod, address slasher);
    event VerifierParamsSet(uint256 verifierStake, uint256 verifierMinAge);
    event VerifierPool(address indexed wallet, bool joined);
    event VerifierPruned(address indexed wallet, uint256 slot);
    event MaxStakeSet(uint256 maxStakePerWallet);
    event PauserSet(address pauser);
    event PausedSet(address indexed by, bool paused);
    event PeerBound(address indexed wallet, bytes peerId, address evicted);
    event PeerVerifierSet(address verifier);

    bytes32 public constant REGISTER_TYPEHASH = keccak256(
        "Register(address wallet,bytes32 peerIdHash,bytes32 metaHash,uint256 stakeAmount,uint256 capsMask,uint256 nonce,uint256 expiry)"
    );
    bytes32 private immutable _CACHED_DOMAIN;
    uint256 private immutable _CACHED_CHAIN;
    mapping(address => uint256) public sigNonces;
    /// @notice Lane G: StakeSnapshot told about every stake change (set once by the owner; address(0) = none yet).
    address public snapshot;
    event SnapshotSet(address snapshot);
    event SnapshotRecordFailed(address indexed wallet, uint256 newStake);

    constructor(address owner_, IERC20 token_) Owned(owner_) {
        token = token_;
        _CACHED_CHAIN = block.chainid;
        _CACHED_DOMAIN = _buildDomain();
    }

    /// @dev Recomputed if the chain id changes (fork), so signatures never replay across chains.
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _CACHED_CHAIN ? _CACHED_DOMAIN : _buildDomain();
    }

    function _buildDomain() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CodProviderRegistry"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    function setParams(uint256 minStake_, uint256 unbondingPeriod_, address slasher_) external onlyOwner {
        require(unbondingPeriod_ >= 1 days && unbondingPeriod_ <= 60 days, "unbonding bounds");
        require(slasher == address(0) || slasher_ == slasher, "slasher fixed");
        require(minStake_ <= maxStakePerWallet, "above max stake");
        minStake = minStake_;
        unbondingPeriod = unbondingPeriod_;
        slasher = slasher_;
        emit ParamsSet(minStake_, unbondingPeriod_, slasher_);
    }

    /// @notice Lane G: set the StakeSnapshot once (it cannot be re-pointed: voting power history must not be swapped).
    function setSnapshot(address snapshot_) external onlyOwner {
        require(snapshot == address(0) && snapshot_ != address(0), "snapshot fixed");
        snapshot = snapshot_;
        emit SnapshotSet(snapshot_);
    }

    /// @dev Lane G hook: report a wallet's new stake. Reverts propagate (a missed checkpoint would skew voting power),
    /// except from slash, which must never be blocked (see slash).
    function _record(address w, uint256 st) private {
        if (snapshot != address(0)) IStakeSnapshot(snapshot).record(w, st);
    }

    function setAppeals(address appeals_) external onlyOwner {
        require(appeals == address(0) && appeals_ != address(0), "appeals fixed");
        appeals = appeals_;
        emit AppealsSet(appeals_);
    }

    function _onlyEscrow() private view {
        require(msg.sender == slasher || (msg.sender == appeals && appeals != address(0)), "not slasher");
    }

    function setVerifierParams(uint256 stake_, uint256 minAge_) external onlyOwner {
        require(minAge_ <= 30 days, "min age");
        require(stake_ >= MIN_VERIFIER_STAKE, "verifier stake floor");
        require(stake_ <= maxStakePerWallet, "above max stake");
        verifierStake = stake_;
        verifierMinAge = minAge_;
        emit VerifierParamsSet(stake_, minAge_);
    }

    function setMaxStake(uint256 max_) external onlyOwner {
        require(max_ >= verifierStake && max_ >= minStake && max_ <= type(uint128).max, "max stake");
        maxStakePerWallet = max_;
        emit MaxStakeSet(max_);
    }

    function setPauser(address pauser_) external onlyOwner {
        pauser = pauser_;
        emit PauserSet(pauser_);
    }

    function setPaused(bool p) external {
        require(msg.sender == owner || (p && msg.sender == pauser && pauser != address(0)), "not owner/pauser");
        paused = p;
        emit PausedSet(msg.sender, p);
    }

    function register(bytes calldata peerId, string calldata meta, uint256 stakeAmount, uint256 capsMask) external {
        _register(msg.sender, peerId, meta, stakeAmount, capsMask);
    }

    /// @notice Gasless registration: a relayer submits the wallet's EIP-712 signature (and, for a
    /// stake, calls the token's permit first). The relayer pays gas; it cannot change any field.
    function registerWithSig(
        address wallet, bytes calldata peerId, string calldata meta, uint256 stakeAmount, uint256 capsMask, uint256 expiry, bytes calldata sig
    ) external {
        require(block.timestamp <= expiry, "expired");
        bytes32 sh = keccak256(abi.encode(REGISTER_TYPEHASH, wallet, keccak256(peerId), keccak256(bytes(meta)), stakeAmount, capsMask, sigNonces[wallet]++, expiry));
        require(_recover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), sh)), sig) == wallet, "bad signature");
        _register(wallet, peerId, meta, stakeAmount, capsMask);
    }

    function _register(address who, bytes calldata peerId, string calldata meta, uint256 stakeAmount, uint256 capsMask) private {
        require(!paused, "paused");
        require(peerId.length > 0 && peerId.length <= 64, "peerId");
        require(bytes(meta).length <= 256, "meta too long");
        Provider storage p = _providers[who];
        if (p.registeredAt == 0) {
            p.registeredAt = uint64(block.timestamp);
            providerList.push(who);
        }
        _setPeer(who, p, peerId);
        p.meta = meta;
        bool capsChanged = p.capsMask != capsMask || !p.active;
        p.capsMask = capsMask;
        p.active = true;
        if (stakeAmount > 0) {
            require(stakeAmount <= type(uint128).max && p.stake + stakeAmount <= maxStakePerWallet, "above max stake");
            token.safeTransferFrom(who, address(this), stakeAmount);
            p.stake += uint128(stakeAmount);
            emit StakeAdded(who, stakeAmount);
        }
        require(p.stake >= minStake, "stake below minimum");
        _sync(who, capsChanged);
        _record(who, p.stake);
        emit Registered(who, peerId, meta, p.stake);
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address) {
        require(sig.length == 65, "sig length");
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        require(uint256(s) <= 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0, "malleable sig");
        address a = ecrecover(digest, v, r, s);
        require(a != address(0), "bad sig");
        return a;
    }

    function updatePeer(bytes calldata peerId, string calldata meta, uint256 capsMask) external {
        Provider storage p = _providers[msg.sender];
        require(p.registeredAt != 0, "not registered");
        require(peerId.length > 0 && peerId.length <= 64 && bytes(meta).length <= 256, "bad input");
        _setPeer(msg.sender, p, peerId);
        p.meta = meta;
        bool capsChanged = p.capsMask != capsMask;
        p.capsMask = capsMask;
        _sync(msg.sender, capsChanged);
        emit PeerUpdated(msg.sender, peerId, meta);
    }

    function deactivate() external {
        _providers[msg.sender].active = false;
        _sync(msg.sender, true);
        emit Deactivated(msg.sender);
    }

    function addStake(uint256 amount) external {
        Provider storage p = _providers[msg.sender];
        require(p.registeredAt != 0, "not registered");
        _addStake(p, amount);
    }

    function requestUnstake(uint256 amount) external {
        Provider storage p = _providers[msg.sender];
        require(amount > 0 && amount <= p.stake, "amount");
        require(p.stake - amount >= locked[msg.sender], "stake locked by open jobs");
        require(snapshot == address(0) || !IStakeSnapshot(snapshot).voteLocked(msg.sender), "stake vote-locked"); // lane G
        p.stake -= uint128(amount);
        p.unbonding += uint128(amount);
        p.unbondingReadyAt = uint64(block.timestamp + unbondingPeriod);
        if (p.stake < minStake) p.active = false;
        _sync(msg.sender, false);
        _record(msg.sender, p.stake);
        emit UnstakeRequested(msg.sender, amount, p.unbondingReadyAt);
    }

    function withdrawStake() external {
        Provider storage p = _providers[msg.sender];
        require(p.unbonding > 0 && block.timestamp >= p.unbondingReadyAt, "not ready");
        uint256 amount = p.unbonding;
        p.unbonding = 0;
        token.safeTransfer(msg.sender, amount);
        _record(msg.sender, p.stake);
        emit StakeWithdrawn(msg.sender, amount);
    }

    /// @notice Called by the escrow after an arbiter rules against a provider. Takes from stake,
    /// then from unbonding stake (so unstaking cannot dodge a pending slash within the period).
    function slash(address wallet, uint256 amount, address to) external returns (uint256 taken) {
        _onlyEscrow();
        Provider storage p = _providers[wallet];
        uint256 a = amount <= p.stake ? amount : p.stake;
        p.stake -= uint128(a);
        uint256 rest = amount - a;
        uint256 b = rest <= p.unbonding ? rest : p.unbonding;
        p.unbonding -= uint128(b);
        taken = a + b;
        if (p.stake < minStake) p.active = false;
        _sync(wallet, false);
        if (snapshot != address(0)) {
            // a dispute must settle even if the snapshot misbehaves: the failure is logged for governance to fix
            try IStakeSnapshot(snapshot).record(wallet, p.stake) {} catch { emit SnapshotRecordFailed(wallet, p.stake); }
        }
        if (taken > 0) token.safeTransfer(to, taken);
        emit Slashed(wallet, taken, to);
    }

    /// @notice Escrow locks `amount` of `wallet`'s free stake (reverts if it is not free).
    /// @dev VerdictAppeals may lock too: an appeal or tiebreak verifier's cover (audit #1).
    function lock(address wallet, uint256 amount) external {
        _onlyEscrow();
        require(freeStake(wallet) >= amount, "stake not free");
        locked[wallet] += amount;
        emit Locked(wallet, amount, locked[wallet]);
    }

    /// @notice Escrow releases a lock (never below zero: a slash may already have consumed the stake).
    function unlock(address wallet, uint256 amount) external {
        _onlyEscrow();
        uint256 l = locked[wallet];
        locked[wallet] = amount < l ? l - amount : 0;
        emit Locked(wallet, 0, locked[wallet]);
    }

    /// @notice Stake not locked by the escrow.
    function freeStake(address wallet) public view returns (uint256) {
        uint256 st = _providers[wallet].stake;
        uint256 l = locked[wallet];
        return st > l ? st - l : 0;
    }

    /// @dev Could `w` judge now: eligible since `asOf - verifierMinAge`, not one of the excluded wallets, and
    /// at least `minFree` of unlocked stake (its cover if its verdict is overturned on appeal).
    function _canJudge(address w, uint8 bit, uint256 asOf, uint256 minFree, address[4] memory ex) private view returns (bool) {
        for (uint256 i = 0; i < 4; i++) if (w == ex[i]) return false;
        return isVerifierFor(w, bit, asOf) && freeStake(w) >= minFree;
    }

    /// @notice Are there at least `need` wallets (other than `ex`) that could judge a dispute about `bit` now?
    /// Exact over the first 256 pool slots; beyond that the live count for `bit` minus every live member
    /// already seen and minus the excluded wallets (optimistic: ignores verifierMinAge and free stake there).
    function hasVerifiers(uint8 bit, address[4] calldata ex, uint256 asOf, uint256 minFree, uint256 need) external view returns (bool) {
        uint256 n = verifierPool.length;
        uint256 lim = n < 256 ? n : 256;
        uint256 found;
        uint256 seen;
        address[4] memory e = ex;
        for (uint256 i = 0; i < lim; i++) {
            address w = verifierPool[i];
            if (_canJudge(w, bit, asOf, minFree, e)) {
                if (++found >= need) return true;
            } else if ((_countedMask[w] >> bit) & 1 == 1) {
                seen++;
            }
        }
        if (n <= 256) return false;
        uint256 used = seen + found;
        for (uint256 k = 0; k < 4; k++) {
            address x = e[k]; // excluded live members beyond the scanned slots are not candidates either
            if (x != address(0) && (_countedMask[x] >> bit) & 1 == 1 && _poolIndex[x] > lim) used++;
        }
        uint256 live = verifierCount[bit];
        return found + (live > used ? live - used : 0) >= need;
    }

    /// @notice Draw a verifier among the first `n` slots (pool size frozen at challenge time) from `seed`:
    /// DRAW_SAMPLES independent samples, then a bounded scan as a fallback. address(0) if nobody qualifies.
    function drawVerifier(bytes32 seed, uint256 n, uint8 bit, address[4] calldata ex, uint256 asOf, uint256 minFree) external view returns (address) {
        if (n == 0) return address(0); // audit t346 #6: an empty pool has nobody to draw (was a division by zero)
        uint256 cur = verifierPool.length;
        address[4] memory e = ex;
        for (uint256 i = 0; i < 32; i++) {
            uint256 k = uint256(keccak256(abi.encode(seed, i))) % n;
            if (k < cur && _canJudge(verifierPool[k], bit, asOf, minFree, e)) return verifierPool[k];
        }
        uint256 start = uint256(seed) % n;
        uint256 lim = n < 256 ? n : 256;
        for (uint256 i = 0; i < lim; i++) {
            uint256 k = (start + i) % n;
            if (k < cur && _canJudge(verifierPool[k], bit, asOf, minFree, e)) return verifierPool[k];
        }
        return address(0);
    }

    // ------------------------------------------------------------------ views
    function isActive(address wallet) public view returns (bool) {
        Provider storage p = _providers[wallet];
        return p.active && p.stake >= minStake;
    }

    function hasCap(address wallet, uint8 bit) external view returns (bool) {
        return isActive(wallet) && (_providers[wallet].capsMask >> bit) & 1 == 1;
    }

    function stakeOf(address wallet) external view returns (uint256) {
        return _providers[wallet].stake;
    }

    function getProvider(address wallet) external view returns (Provider memory) {
        return _providers[wallet];
    }

    function providerCount() external view returns (uint256) {
        return providerList.length;
    }

    function walletForPeer(bytes calldata peerId) external view returns (address) {
        return walletOfPeer[keccak256(peerId)];
    }

    /// @notice Is `w` a live pool member with capability `bit` (counted in verifierCount)?
    function inPoolFor(address w, uint8 bit) external view returns (bool) {
        return (_countedMask[w] >> bit) & 1 == 1;
    }

    function poolSize() external view returns (uint256) {
        return verifierPool.length;
    }

    /// @notice Could `w` judge a dispute about capability `bit` opened at time `asOf`? Eligibility
    /// must have been continuous (same caps, stake >= verifierStake, active) since asOf - minAge.
    function isVerifierFor(address w, uint8 bit, uint256 asOf) public view returns (bool) {
        uint64 since = verifierSince[w];
        Provider storage p = _providers[w];
        return since != 0 && uint256(since) + verifierMinAge <= asOf && p.active && p.stake >= minStake && p.stake >= verifierStake
            && (p.capsMask >> bit) & 1 == 1;
    }

    /// @notice Re-evaluate one wallet's pool membership (e.g. after the owner changed verifierStake).
    function syncVerifier(address w) external {
        _sync(w, false);
    }

    /// @dev Pool slots are STABLE (security fix 2026-12-03): leaving the pool only clears verifierSince
    /// (a tombstone) and keeps the slot, so nobody can reorder or shrink the pool between a challenge's
    /// seed block and assignVerifier (swap-remove used to let a pool member move another verifier into its
    /// own slot, or push it past the end, after seeing the seed). Re-joining reuses the slot with a fresh
    /// clock. Dead slots are compacted by prune() only while no draw can be pending.
    function _sync(address w, bool reset) private {
        Provider storage p = _providers[w];
        bool ok = p.active && p.stake >= minStake && p.stake >= verifierStake && p.stake > 0;
        uint256 idx = _poolIndex[w];
        bool live = idx != 0 && verifierSince[w] != 0;
        if (ok) {
            if (idx == 0) {
                verifierPool.push(w);
                _poolIndex[w] = verifierPool.length;
                verifierSince[w] = uint64(block.timestamp);
                emit VerifierPool(w, true);
            } else if (!live) {
                verifierSince[w] = uint64(block.timestamp); // back in its old slot; eligibility clock restarts
                emit VerifierPool(w, true);
            } else if (reset) {
                verifierSince[w] = uint64(block.timestamp); // caps changed: eligibility clock restarts
            }
        } else if (live) {
            verifierSince[w] = 0;
            emit VerifierPool(w, false);
        }
        _recount(w, verifierSince[w] != 0 ? p.capsMask : 0);
    }

    /// @dev Keep verifierCount in step with the pool (only the bits that changed are touched).
    function _recount(address w, uint256 mask) private {
        uint256 old = _countedMask[w];
        if (old == mask) return;
        uint256 diff = old ^ mask;
        while (diff != 0) {
            uint256 low = diff & (~diff + 1);
            uint8 bit = uint8(_log2(low));
            if (mask & low != 0) verifierCount[bit] += 1;
            else verifierCount[bit] -= 1;
            diff ^= low;
        }
        _countedMask[w] = mask;
    }

    function _log2(uint256 x) private pure returns (uint256 r) {
        while (x > 1) {
            x >>= 1;
            r++;
        }
    }

    /// @notice True when no verifier draw can be pending, so pool slots may move.
    function canPrune() public view returns (bool) {
        if (slasher == address(0)) return true;
        if (!_noDraw(slasher)) return false;
        return appeals == address(0) || _noDraw(appeals);
    }

    /// @dev No verifier draw of `src` (escrow or appeals) can still be pending.
    function _noDraw(address src) private view returns (bool) {
        IDrawState e = IDrawState(src);
        return e.pendingDraws() == 0 || block.number > e.lastSeedBlock() + 256; // a seed older than 256 blocks can never be drawn
    }

    /// @notice Remove a wallet's dead pool slot (anyone; keeps the pool from filling with tombstones).
    function prune(address w) external {
        uint256 idx = _poolIndex[w];
        require(idx != 0 && verifierSince[w] == 0, "not a dead slot");
        require(canPrune(), "draw pending");
        address last = verifierPool[verifierPool.length - 1];
        verifierPool[idx - 1] = last;
        _poolIndex[last] = idx;
        verifierPool.pop();
        _poolIndex[w] = 0;
        emit VerifierPruned(w, idx - 1);
    }

    /// @dev `who` is the provider wallet (msg.sender, or the signer in registerWithSig; never the relayer).
    function _setPeer(address who, Provider storage p, bytes calldata peerId) private {
        bytes32 h = keccak256(peerId);
        address cur = walletOfPeer[h];
        require(cur == address(0) || cur == who, "peerId used by another wallet");
        _unbindOld(p, h);
        walletOfPeer[h] = who;
        p.peerId = peerId;
    }

    function _unbindOld(Provider storage p, bytes32 h) private {
        if (p.peerId.length == 0) return;
        bytes32 o = keccak256(p.peerId);
        if (o == h) return;
        delete walletOfPeer[o];
        delete peerProven[o];
    }

    function setPeerVerifier(address v) external onlyOwner {
        require(peerVerifier == address(0) && v != address(0), "set once");
        peerVerifier = v;
        emit PeerVerifierSet(v);
    }

    /// @notice The 32 bytes a provider signs with its libp2p Ed25519 peer key to bind the peer id to `wallet`.
    function peerBindMessage(address wallet) public view returns (bytes32) {
        return keccak256(abi.encode("cod-peer-bind/1", block.chainid, address(this), wallet));
    }

    /// @notice RT4-01: prove possession of the peer id's Ed25519 key (signature r||s over peerBindMessage(msg.sender)) and
    /// bind it to msg.sender, evicting an unproven squatter. Works before register (register then finds the binding).
    function bindPeer(bytes calldata peerId, bytes32 r, bytes32 s) external {
        require(peerVerifier != address(0), "no peer verifier");
        // identity multihash of a protobuf Ed25519 public key: 0x00 0x24 | 0x08 0x01 0x12 0x20 | key(32)
        require(peerId.length == 38 && bytes6(peerId[:6]) == bytes6(0x002408011220), "ed25519 peer id only");
        require(IPeerKeyVerifier(peerVerifier).verify(bytes32(peerId[6:38]), r, s, peerBindMessage(msg.sender)), "bad peer signature");
        bytes32 h = keccak256(peerId);
        address cur = walletOfPeer[h];
        if (cur != address(0) && cur != msg.sender) delete _providers[cur].peerId; // the squatter's record no longer names it
        Provider storage p = _providers[msg.sender];
        _unbindOld(p, h);
        if (p.peerId.length > 0) p.peerId = peerId;
        walletOfPeer[h] = msg.sender;
        peerProven[h] = true;
        emit PeerBound(msg.sender, peerId, cur == msg.sender ? address(0) : cur);
    }

    function _addStake(Provider storage p, uint256 amount) private {
        require(!paused, "paused");
        require(amount <= type(uint128).max && p.stake + amount <= maxStakePerWallet, "above max stake");
        token.safeTransferFrom(msg.sender, address(this), amount);
        p.stake += uint128(amount);
        _sync(msg.sender, false);
        _record(msg.sender, p.stake);
        emit StakeAdded(msg.sender, amount);
    }
}
