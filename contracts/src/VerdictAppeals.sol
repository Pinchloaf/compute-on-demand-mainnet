// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./IERC20.sol";
import {ProviderRegistry} from "./ProviderRegistry.sol";
import {JobEscrow} from "./JobEscrow.sol";

/// @title VerdictAppeals - second (and, on disagreement, third) opinion on a drawn verifier's verdict.
/// @notice A verdict in JobEscrow settles the job at once, but the verifier that gave it (V1) keeps its cover (job
/// 2 x job amount + 2 challenge bonds, H1) locked for the job's appealWindow. Inside that window the losing side may appeal by
/// posting the job's challenge bond. Contract batch 2026-12-12 (audit #1 / CO-1): no single appeal verifier can
/// overturn V1 any more.
///  - A second verifier (V2) is drawn exactly like the first (later blockhash, frozen candidate set; never either
///    party or V1) and must have free stake >= the cover, which is LOCKED while it judges (V2 posts its own collateral).
///  - V2 agrees with V1 -> appeal fails: V2 gets the verifier fee from the bond, V1 the rest; both covers unlocked.
///  - V2 disagrees -> a third verifier (V3, never the parties, V1 or V2) is drawn with its own locked cover, and
///    2-of-3 decides. The verifier in the minority is slashed its whole cover:
///      upheld (V3 = V1): V2's cover is slashed to the protocol (tip recipient); V3 gets the fee, V1 the rest of the bond.
///      overturned (V3 = V2): V1's cover is slashed; V2 and V3 get a fee each; the appellant gets its bond back plus
///      up to cover / 2 (job amount + challenge bond: what the false verdict cost it); the rest goes to the protocol.
///    H1 (2026-12-12): no path pays a verifier coalition more than the job is worth; see contract-issues H1 note.
///  - Nobody drawn / nobody answers (maxVerifierAttempts per stage) -> the appeal lapses: verdict stands, bond back,
///    every cover unlocked. No appeal in the window -> anyone calls release() to unlock V1's cover.
///  - Money settled by the first verdict is never moved again: slashed covers are the compensation.
///  - Payouts are pull-on-failure (audit #10): a transfer that fails is credited for withdrawCredit.
///  - Verdicts may be relayed (submitVerdictWithSig, EIP-712 domain "CodVerdictAppeals"); the stage is signed.
///  - C-05: an appeal draw whose seed expired (nobody drew within 256 blocks) is re-seeded while the job's verifyWindow
///    after the appeal is open, instead of lapsing the appeal.
///  - D1 launch guard (lane C 2026-12-12, Darren t252u): while launchGuard is on, the escrow's arbiter (the Safe) may
///    rule finally on a verdict that is still inside its appeal window or under appeal (arbitrate). It acts as the
///    deciding vote of the 2-of-3: overturning slashes V1's cover (the wronged side is made whole, cover / 2 + any bond;
///    a V2 that already disagreed with V1 gets its fee; the rest to the protocol); upholding slashes a dissenting V2 and
///    gives V1 the appellant's bond. The owner can switch the guard off once (endLaunchGuard); it cannot be switched on
///    again. Rationale: fake verifier wallets get past any minimum pool count (C-02), so at launch a human backstop
///    stays possible for the length of the appeal window. Every ruling emits ArbiterRuled.
contract VerdictAppeals {
    struct Round {
        uint8 state; // 0 none (appealable while the window is open), 1 appeal open, 2 closed
        uint8 stage; // 2 second verifier, 3 tiebreak (third verifier)
        uint8 attempts; // draws in the current stage
        uint32 poolN;
        uint64 seedBlock;
        uint64 appealedAt;
        uint64 verifyDeadline;
        uint128 bond;
        address appellant;
        address verifier; // current drawn verifier (V2 or V3)
        address prevVerifier; // stage 2: the silent previous draw, excluded from the next one
        address second; // stage 3: V2 (it disagreed with V1)
    }

    JobEscrow public immutable escrow;
    ProviderRegistry public immutable registry;
    IERC20 public immutable token;
    mapping(uint256 => Round) public rounds;
    /// @notice Draw state read by the registry (it compacts its pool only while no draw can be pending).
    uint256 public pendingDraws;
    uint256 public lastSeedBlock;
    /// @notice Payouts whose transfer failed (audit #10), withdrawable to the payee only.
    mapping(address => uint256) public credits;
    uint256 private _lock = 1;
    /// @notice D1 launch guard: the arbiter may rule on verdicts inside their appeal window. One-way off (endLaunchGuard).
    bool public launchGuard = true;
    bytes32 public constant VERDICT_TYPEHASH = keccak256("AppealVerdict(uint256 id,uint8 stage,bool providerCorrect,bytes32 verifierResultHash)");
    bytes32 private immutable _CACHED_DOMAIN;
    uint256 private immutable _CACHED_CHAIN;

    event Appealed(uint256 indexed id, address indexed appellant, uint256 bond);
    event VerifierDrawPending(uint256 indexed id, uint256 seedBlock, uint8 attempt);
    event VerifierAssigned(uint256 indexed id, address indexed verifier, uint256 verifyDeadline, uint8 attempt);
    event AppealVerdict(uint256 indexed id, uint8 stage, address indexed verifier, bool providerCorrect, bytes32 verifierResultHash);
    event AppealTiebreak(uint256 indexed id, address indexed first, address indexed second);
    event AppealResolved(uint256 indexed id, address indexed verifier, bool providerCorrect, bool overturned, uint256 slashed);
    event AppealLapsed(uint256 indexed id);
    event CoverReleased(uint256 indexed id, address indexed verifier);
    event ArbiterRuled(uint256 indexed id, address indexed arbiter, bool providerCorrect, bool overturned, uint256 slashed);
    event LaunchGuardEnded();
    event Credited(address indexed payee, uint256 amount);
    event CreditWithdrawn(address indexed payee, uint256 amount);

    modifier nonReentrant() {
        require(_lock == 1, "reentrancy");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(JobEscrow escrow_) {
        escrow = escrow_;
        registry = escrow_.registry();
        token = escrow_.token();
        _CACHED_CHAIN = block.chainid;
        _CACHED_DOMAIN = _buildDomain();
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _CACHED_CHAIN ? _CACHED_DOMAIN : _buildDomain();
    }

    function _buildDomain() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CodVerdictAppeals"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    /// @notice Can the verdict on job id still be appealed? Returns the first verifier, its verdict and the window end.
    function appealable(uint256 id) public view returns (bool ok, address first, bool providerCorrect, uint256 until) {
        uint64 at;
        (first, at, providerCorrect) = escrow.verdicts(id);
        (,, uint64 win,,) = escrow.terms(id);
        until = uint256(at) + win;
        ok = first != address(0) && rounds[id].state == 0 && escrow.windowOpen(until); // C-16 grace
    }

    function _cover(uint256 id) private view returns (uint256 cover) {
        (,,,, cover) = escrow.terms(id);
    }

    function appeal(uint256 id) external nonReentrant {
        (bool ok, address first, bool pc,) = appealable(id);
        require(ok, "no appeal open");
        (address buyer, address provider,,,,, uint8 capBit,,,) = escrow.jobs(id);
        require(msg.sender == (pc ? buyer : provider), "not the losing side");
        require(registry.hasVerifiers(capBit, [buyer, provider, first, address(0)], block.timestamp, _cover(id), 1), "no verifier available");
        (,,, uint128 bond,,,,) = escrow.challenges(id);
        Round storage r = rounds[id];
        r.state = 1;
        r.stage = 2;
        r.appellant = msg.sender;
        r.bond = bond;
        r.appealedAt = uint64(block.timestamp);
        r.poolN = uint32(registry.poolSize());
        _seed(id, r);
        require(token.transferFrom(msg.sender, address(this), bond), "transferFrom failed");
        emit Appealed(id, msg.sender, bond);
    }

    /// @notice Draw the current stage's verifier (anyone, from the block after the seed). Its cover is locked.
    function assignVerifier(uint256 id) external nonReentrant {
        Round storage r = rounds[id];
        require(r.state == 1 && r.verifier == address(0) && r.seedBlock != 0, "no draw pending");
        require(block.number > r.seedBlock, "draw next block");
        bytes32 seed = blockhash(r.seedBlock);
        r.seedBlock = 0;
        pendingDraws -= 1;
        (, uint64 vw,,,) = escrow.terms(id);
        if (seed == bytes32(0)) {
            // A8-02 (RT3-01 parity with EscrowDisputes): an expired seed (nobody drew within 256 blocks, e.g. a party that
            // peeked at drawVerifier and did not like the result) costs a draw attempt; after maxVerifierAttempts, or once
            // the verifyWindow is over, the appeal lapses instead of re-seeding for free.
            r.attempts += 1;
            if (r.attempts >= escrow.maxVerifierAttempts() || !escrow.windowOpen(uint256(r.appealedAt) + vw)) return _lapse(id, r);
            return _seed(id, r);
        }
        r.attempts += 1;
        (address buyer, address provider,,,,, uint8 capBit,,,) = escrow.jobs(id);
        (address first,,) = escrow.verdicts(id);
        uint256 cover = _cover(id);
        address w = registry.drawVerifier(
            keccak256(abi.encode(seed, id, r.stage, r.attempts, "appeal")),
            r.poolN,
            capBit,
            [buyer, provider, first, r.stage == 3 ? r.second : r.prevVerifier],
            r.appealedAt,
            cover
        );
        if (w == address(0)) {
            if (r.attempts < escrow.maxVerifierAttempts()) return _seed(id, r);
            return _lapse(id, r);
        }
        registry.lock(w, cover); // the appeal / tiebreak verifier's own collateral
        r.verifier = w;
        r.verifyDeadline = uint64(block.timestamp + vw);
        emit VerifierAssigned(id, w, r.verifyDeadline, r.attempts);
    }

    function submitVerdict(uint256 id, bool providerCorrect, bytes32 verifierResultHash) external nonReentrant {
        _verdict(id, msg.sender, providerCorrect, verifierResultHash);
    }

    /// @notice Gasless verdict: a relayer submits the verifier's signed AppealVerdict (stage included).
    function submitVerdictWithSig(uint256 id, bool providerCorrect, bytes32 verifierResultHash, bytes calldata sig) external nonReentrant {
        bytes32 sh = keccak256(abi.encode(VERDICT_TYPEHASH, id, rounds[id].stage, providerCorrect, verifierResultHash));
        _verdict(id, _recover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), sh)), sig), providerCorrect, verifierResultHash);
    }

    function _verdict(uint256 id, address who, bool pc, bytes32 resultHash) private {
        Round storage r = rounds[id];
        require(r.state == 1 && who == r.verifier && who != address(0) && escrow.windowOpen(r.verifyDeadline), "not the verifier / too late");
        (address first,, bool firstPc) = escrow.verdicts(id);
        uint256 cover = _cover(id);
        uint256 fee = escrow.verifierFee(r.bond);
        emit AppealVerdict(id, r.stage, who, pc, resultHash);
        if (r.stage == 2) {
            if (pc == firstPc) {
                // V2 agrees with V1: the appeal fails.
                r.state = 2;
                registry.unlock(first, cover);
                registry.unlock(who, cover);
                _pay(who, fee);
                _pay(first, r.bond - fee);
                emit AppealResolved(id, who, pc, false, 0);
            } else {
                // Disagreement: draw a third verifier; V2's cover stays locked.
                r.stage = 3;
                r.second = who;
                r.verifier = address(0);
                r.verifyDeadline = 0;
                r.attempts = 0;
                r.prevVerifier = address(0);
                emit AppealTiebreak(id, first, who);
                _seed(id, r);
            }
            return;
        }
        // Stage 3: 2-of-3.
        r.state = 2;
        address second = r.second;
        registry.unlock(who, cover);
        registry.unlock(first, cover);
        registry.unlock(second, cover);
        uint256 slashed;
        if (pc == firstPc) {
            slashed = registry.slash(second, cover, address(this));
            _pay(who, fee);
            _pay(first, r.bond - fee);
            _pay(escrow.slashSink(), slashed); // H1: no windfall to V1 (an attacker holding V1 + V3 gains nothing extra)
            emit AppealResolved(id, who, pc, false, slashed);
        } else {
            slashed = registry.slash(first, cover, address(this));
            uint256 pot = uint256(r.bond) + slashed;
            uint256 f2 = fee < pot ? fee : pot;
            _pay(second, f2);
            pot -= f2;
            uint256 f3 = fee < pot ? fee : pot;
            _pay(who, f3);
            pot -= f3;
            // H1: the appellant is made whole (bond back + up to job amount + challenge bond = cover / 2), not enriched;
            // the rest of V1's slashed cover goes to the protocol, so appealing an honest verdict is not a lottery.
            uint256 comp = uint256(r.bond) + cover / 2;
            if (comp > pot) comp = pot;
            _pay(r.appellant, comp);
            if (pot > comp) _pay(escrow.slashSink(), pot - comp);
            emit AppealResolved(id, who, pc, true, slashed);
        }
    }

    /// @notice Current verifier silent: draw another (next block), or let the appeal lapse after maxVerifierAttempts.
    function verifierTimeout(uint256 id) external nonReentrant {
        Round storage r = rounds[id];
        require(r.state == 1 && r.verifier != address(0) && block.timestamp > r.verifyDeadline, "not timed out");
        require(!escrow.sequencerHoldAt(r.verifyDeadline), "sequencer grace"); // C-16, bounded (RT2-03)
        registry.unlock(r.verifier, _cover(id));
        if (r.attempts >= escrow.maxVerifierAttempts()) {
            r.verifier = address(0);
            return _lapse(id, r);
        }
        r.prevVerifier = r.verifier;
        r.verifier = address(0);
        r.verifyDeadline = 0;
        _seed(id, r);
    }

    /// @notice D1 launch guard: the arbiter's final ruling on a verdict inside its appeal window (no appeal yet), under
    /// appeal (any stage, any time), or - overturn only, inside the window - after V2 agreed with V1 and closed the appeal
    /// (so two captured wallets as V1 and V2 cannot outrun the guard). Money settled by the first verdict is not moved;
    /// slashed covers are the compensation.
    function arbitrate(uint256 id, bool pc) external nonReentrant {
        address arb = escrow.arbiter();
        require(launchGuard && arb != address(0) && msg.sender == arb, "no arbiter");
        Round storage r = rounds[id];
        (bool ok, address first, bool firstPc, uint256 until) = appealable(id);
        uint256 cover = _cover(id);
        uint256 bond = r.bond; // 0 when nobody appealed
        uint256 slashed;
        uint256 pot;
        if (r.state == 2) {
            // V2 agreed with V1 (covers already released, bond already paid): both are slashed if the arbiter overturns.
            require(r.stage == 2 && r.verifier != address(0) && escrow.windowOpen(until) && pc != firstPc, "not appealable");
            address v2 = r.verifier;
            r.verifier = address(0);
            slashed = registry.slash(first, cover, address(this)) + registry.slash(v2, cover, address(this));
            pot = slashed;
        } else {
            require(ok || r.state == 1, "not appealable");
            address second = r.second;
            r.state = 2;
            if (r.seedBlock != 0) {
                r.seedBlock = 0;
                pendingDraws -= 1;
            }
            registry.unlock(first, cover);
            if (r.verifier != address(0)) registry.unlock(r.verifier, cover);
            if (second != address(0)) registry.unlock(second, cover);
            if (pc == firstPc) {
                // Upheld: a V2 that sided against V1 is slashed to the protocol; V1 gets the appellant's bond.
                if (second != address(0)) {
                    slashed = registry.slash(second, cover, address(this));
                    _pay(escrow.slashSink(), slashed);
                }
                _pay(first, bond);
                emit ArbiterRuled(id, msg.sender, pc, false, slashed);
                return;
            }
            slashed = registry.slash(first, cover, address(this));
            pot = bond + slashed;
            if (second != address(0)) {
                uint256 f = escrow.verifierFee(bond);
                if (f > pot) f = pot;
                _pay(second, f); // V2 was right
                pot -= f;
            }
        }
        // Overturned: the wronged side is made whole (bond back + cover / 2 = job amount + challenge bond); rest to the protocol.
        (address buyer, address provider,,,,,,,,) = escrow.jobs(id);
        uint256 comp = bond + cover / 2;
        if (comp > pot) comp = pot;
        _pay(firstPc ? buyer : provider, comp);
        if (pot > comp) _pay(escrow.slashSink(), pot - comp);
        emit ArbiterRuled(id, msg.sender, pc, true, slashed);
    }

    /// @notice Switch the D1 launch guard off for good (escrow owner only).
    function endLaunchGuard() external {
        require(msg.sender == escrow.owner(), "not owner");
        launchGuard = false;
        emit LaunchGuardEnded();
    }

    /// @notice No appeal within the window: unlock the first verifier's cover (anyone).
    function release(uint256 id) external nonReentrant {
        (address first, uint64 at,) = escrow.verdicts(id);
        (,, uint64 win,, uint128 cover) = escrow.terms(id);
        Round storage r = rounds[id];
        require(first != address(0) && r.state == 0 && block.timestamp > uint256(at) + win, "appeal window open");
        require(!escrow.sequencerHoldAt(uint256(at) + win), "sequencer grace"); // C-16, bounded (RT2-03)
        r.state = 2;
        registry.unlock(first, cover);
        emit CoverReleased(id, first);
    }

    /// @notice Pay out a payee's credited balance (failed transfer); only ever to the payee.
    function withdrawCredit(address payee) external nonReentrant {
        uint256 a = credits[payee];
        require(a > 0, "no credit");
        credits[payee] = 0;
        require(token.transfer(payee, a), "transfer failed");
        emit CreditWithdrawn(payee, a);
    }

    function _seed(uint256 id, Round storage r) private {
        r.seedBlock = uint64(block.number);
        pendingDraws += 1;
        lastSeedBlock = block.number;
        emit VerifierDrawPending(id, block.number, r.attempts + 1);
    }

    /// @dev The appeal could not be judged: the verdict stands, the bond goes back, every cover is released.
    function _lapse(uint256 id, Round storage r) private {
        r.state = 2;
        (address first,,) = escrow.verdicts(id);
        uint256 cover = _cover(id);
        registry.unlock(first, cover);
        if (r.second != address(0)) registry.unlock(r.second, cover);
        _pay(r.appellant, r.bond);
        emit AppealLapsed(id);
    }

    /// @dev Transfer, or credit on failure (blocklisted payee) so settlement never reverts.
    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok, bytes memory data) = address(token).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (!(ok && (data.length == 0 || (data.length == 32 && abi.decode(data, (bool)))))) {
            credits[to] += amount;
            emit Credited(to, amount);
        }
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
}
