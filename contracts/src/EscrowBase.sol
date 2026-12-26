// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer} from "./IERC20.sol";
import {Owned} from "./Owned.sol";
import {ProviderRegistry} from "./ProviderRegistry.sol";
import {Reputation} from "./Reputation.sol";

/// @notice Chainlink L2 Sequencer Uptime Feed (answer 0 = up, 1 = down; startedAt = when the status last changed).
interface ISequencerFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @title EscrowBase - the storage, events and shared money helpers of JobEscrow.
/// @notice Contract batch 2026-12-12: JobEscrow was ~200 bytes under EIP-170, so the dispute flow (challenge,
/// verifier draw, verdict, timeout, arbiter) lives in EscrowDisputes, which JobEscrow DELEGATECALLs. Both inherit
/// this contract and declare no storage of their own, so they share one storage layout. The module address is an
/// immutable created in JobEscrow's constructor: there is no upgrade path and no owner hook to change it.
///
/// Money rules shared by both (audit #10 / CO-3, #11 / CO-2):
///  - Pull payments: every payout tries a USDC transfer; if it fails (blocklisted payee or tip wallet), the amount
///    is credited to credits[payee] and settlement continues. withdrawCredit(payee) pays it later, only to the payee.
///  - owed = USDC the escrow owes (job amounts, session holds, bonds, slashed stake in transit, credits). The launch
///    cap counts owed, never balanceOf, so unsolicited transfers cannot fill it. Stray USDC is NOT sweepable.
abstract contract EscrowBase is Owned {
    using SafeTransfer for IERC20;

    uint16 public constant MAX_TIP_BPS = 1000; // 10% hard cap
    uint16 public constant MIN_TIP_BPS = 50; // 0.5% hard floor: the tip can never be set to 0
    uint16 public constant DEFAULT_TIP_BPS = 200; // 2%
    uint256 public constant MIN_DISPUTE_WINDOW = 5 minutes;
    uint256 public constant MAX_DISPUTE_WINDOW = 7 days;
    /// @notice Floor for providerDisputeStake (0.005 USDC): the owner can never make disputes free of a deposit.
    uint256 public constant MIN_PROVIDER_DISPUTE_STAKE = 5_000;
    /// @notice C-16: after the sequencer comes back up, expiry actions wait this long and windows that closed during
    /// the outage (or within this long before it) still accept calls.
    uint256 public constant SEQUENCER_GRACE = 1 hours;
    /// @notice RT2-03: no sequencer status (honest outage or a bad feed) holds an expiry action or keeps a window open more
    /// than this long past its deadline: after it, the fallback is to proceed as if there were no feed.
    uint256 public constant MAX_SEQ_HOLD = 2 days;

    enum JobStatus { None, Funded, Committed, Challenged, Paid, Refunded, Resolved }
    enum SessionStatus { None, Open, Closed }

    struct Job {
        address buyer;
        address provider;
        uint128 amount;
        uint64 deadline; // provider must commit by this time
        uint64 committedAt;
        uint16 tipBps;
        uint8 capBit; // capability class, used to pick a verifier
        JobStatus status;
        bytes32 specHash; // hash of the job request (tool + args) agreed off-chain
        bytes32 resultHash; // keccak256 of the result bytes, committed by the provider
    }

    struct Challenge {
        address verifier;
        uint64 verifyDeadline;
        uint8 attempts;
        uint128 bond;
        uint64 seedBlock; // != 0: a draw is pending, seeded by blockhash(seedBlock)
        uint64 challengedAt; // eligibility snapshot time
        uint32 poolN; // verifier pool size at challenge time (indices drawn in [0, poolN))
        address prevVerifier;
    }

    struct Session {
        address buyer;
        address provider;
        uint128 hold;
        uint64 expiresAt;
        uint16 tipBps;
        SessionStatus status;
        bytes32 specHash;
    }

    /// @notice Per-job snapshot taken at createJob: the windows in force then, the provider deposit (locked in the
    /// registry from commitResult until the job ends, SWEEP-C2), and the cover a verifier must have free to judge it.
    struct Terms {
        uint64 disputeWindow;
        uint64 verifyWindow; // also the bounded window in which an empty verifier draw is retried (audit #9)
        uint64 appealWindow;
        uint128 deposit;
        uint128 cover;
    }

    /// @notice A drawn verifier's verdict, read by VerdictAppeals.
    struct VerdictRecord {
        address verifier;
        uint64 at;
        bool providerCorrect;
    }

    IERC20 public immutable token;
    ProviderRegistry public immutable registry;
    Reputation public immutable reputation;

    address public tipRecipient;
    uint16 public tipBps;
    address public arbiter; // optional override for challenges; address(0) = fully automatic
    uint64 public disputeWindow = 1 hours;
    uint64 public verifyWindow = 1 hours;
    uint64 public claimWindow = 1 days;
    uint64 public challengeCooldown = 1 hours; // multiplied by the buyer's lost challenges
    uint16 public challengeBondBps = 1000; // 10% of the job amount ...
    uint128 public challengeBondMin = 10_000; // ... but at least 0.01 USDC
    uint16 public verifierShareBps = 5000; // share of the bond to the verifier (same whichever way it rules)
    uint8 public maxVerifierAttempts = 2;
    uint8 public repeatOffenderLosses = 2; // provider losses after which the escrowed amount is also slashed from stake

    uint256 public nextJobId = 1;
    uint256 public nextSessionId = 1;
    mapping(uint256 => Job) public jobs;
    mapping(uint256 => Challenge) public challenges;
    mapping(uint256 => Session) public sessions;
    mapping(address => mapping(uint256 => bool)) public nonceUsed;
    uint256 public tipsPaid;
    uint256 public pendingDraws;
    uint256 public providerDisputeStake = 1e6; // 1 USDC default
    uint256 public maxJobAmount = 50e6; // 50 USDC
    uint256 public maxSessionHold = 50e6; // 50 USDC
    uint256 public maxEscrowBalance = 10_000e6; // 10,000 USDC of OWED funds (audit #11)
    bool public paused;
    address public pauser;
    mapping(uint256 => bool) public disputable;
    uint256 public lastSeedBlock;
    uint256 internal _lock = 1;
    mapping(uint256 => Terms) public terms;
    mapping(uint256 => VerdictRecord) public verdicts;
    mapping(uint256 => uint64) public sessionClaimWindow;
    uint64 public appealWindow = 1 hours;
    uint8 public minDisputeVerifiers = 3; // H1: V1 + appeal V2 + tiebreak V3 eligible at hire time
    /// @notice USDC the escrow owes (audit #11): what the launch cap counts. balanceOf(escrow) >= owed always.
    uint256 public owed;
    /// @notice Payouts whose transfer failed (audit #10): withdrawable by anyone for the payee, to the payee only.
    mapping(address => uint256) public credits;
    /// @notice SWEEP-C1/C2/C3: smallest job amount that can be disputable (100 units = 0.0001 USDC by default, the relayer's
    /// minimum job; market LLM jobs cost ~0.0004 USDC), so dust jobs carry no dispute machinery. Owner-settable. The provider deposit itself is only locked at commitResult (the provider's own act).
    uint256 public minDisputableAmount = 100;
    /// @notice C-16 (lane C batch 2): L2 Sequencer Uptime Feed; address(0) = no check (Base Sepolia has no feed; Base
    /// mainnet: 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433 per docs.chain.link). Owner-settable so a broken feed can be removed.
    address public sequencerFeed;
    /// @notice RT3-02 / H1: slashed verifier covers and repeat-offender stake go to this sink, fixed at construction (the
    /// initial tip recipient, i.e. the protocol), never to the governable tip recipient.
    address public slashSink;

    bytes32 public constant VERDICT_TYPEHASH = keccak256("SubmitVerdict(uint256 id,bool providerCorrect,bytes32 verifierResultHash)");

    event TipConfig(address recipient, uint16 bps);
    event JobCreated(uint256 indexed id, address indexed buyer, address indexed provider, uint256 amount, uint256 deadline, bytes32 specHash, uint16 tipBps, uint8 capBit);
    event ResultCommitted(uint256 indexed id, bytes32 resultHash);
    event JobPaid(uint256 indexed id, uint256 toProvider, uint256 tip);
    event JobRefunded(uint256 indexed id, uint256 amount);
    event JobChallenged(uint256 indexed id, address indexed buyer, uint256 bond);
    event VerifierAssigned(uint256 indexed id, address indexed verifier, uint256 verifyDeadline, uint8 attempt);
    event VerifierDrawPending(uint256 indexed id, uint256 seedBlock, uint8 attempt);
    event JobDisputable(uint256 indexed id, bool disputable, uint256 providerStake, uint256 required);
    event ProviderDisputeStakeSet(uint256 stake);
    event LimitsSet(uint256 maxJobAmount, uint256 maxSessionHold, uint256 maxEscrowBalance);
    event PauserSet(address pauser);
    event PausedSet(address indexed by, bool paused);
    event Verdict(uint256 indexed id, address indexed verifier, bool providerCorrect, bytes32 verifierResultHash);
    /// outcome: 1 provider correct, 2 provider wrong, 3 split 50/50, 4 withdrawn (nobody drew), 5 (old sets only)
    event JobResolved(uint256 indexed id, uint8 outcome, uint256 toProvider, uint256 toBuyer, uint256 toVerifier, uint256 tip, uint256 slashed);
    event SessionOpened(uint256 indexed id, address indexed buyer, address indexed provider, uint256 hold, uint256 expiresAt, bytes32 specHash, uint16 tipBps);
    event SessionCloseRequested(uint256 indexed id, uint256 expiresAt);
    event SessionClaimed(uint256 indexed id, uint256 toProvider, uint256 tip, uint256 refunded);
    event SessionExpired(uint256 indexed id, uint256 refunded);
    event NonceUsed(address indexed buyer, uint256 nonce);
    event DisputeParamsSet(uint64 appealWindow, uint8 minDisputeVerifiers);
    event MinDisputableAmountSet(uint256 amount);
    // contract batch 2026-12-12
    event WindowsSet(uint64 disputeWindow, uint64 verifyWindow, uint64 claimWindow, uint64 challengeCooldown); // CO-4
    event ChallengeParamsSet(uint16 bondBps, uint128 bondMin, uint16 verifierShareBps, uint8 maxAttempts, uint8 repeatLosses); // CO-4
    event ArbiterSet(address arbiter);
    event Credited(address indexed payee, uint256 amount); // audit #10: transfer failed, amount kept for withdrawCredit
    event CreditWithdrawn(address indexed payee, uint256 amount);
    event RelayFeePaid(address indexed buyer, address indexed relayer, uint256 fee); // E-1
    event SequencerFeedSet(address feed); // C-16

    modifier nonReentrant() {
        _enter();
        _;
        _lock = 1;
    }

    function _enter() private {
        require(_lock == 1, "reentrancy");
        _lock = 2;
    }

    constructor(address owner_, IERC20 token_, ProviderRegistry registry_, Reputation reputation_) Owned(owner_) {
        token = token_;
        registry = registry_;
        reputation = reputation_;
    }

    /// @notice EIP-712 domain of the escrow (always the escrow's address: the module runs in its context).
    function DOMAIN_SEPARATOR() public view virtual returns (bytes32) {
        return _buildDomain();
    }

    function _buildDomain() internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("CodJobEscrow"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    /// @notice Tip on a payout, rounded UP so no job is too small to carry it (floor 0.5% stays real).
    function tipOf(uint256 gross, uint16 bps) public pure returns (uint256) {
        return gross == 0 ? 0 : (gross * bps + 9999) / 10000;
    }

    /// @notice Bond the buyer must post now: max(min, bps * amount), doubled per lost challenge (max 8x).
    function bondFor(address buyer, uint256 amount) public view returns (uint256) {
        (, uint64 lost,) = reputation.buyers(buyer);
        uint256 b = (amount * challengeBondBps) / 10000;
        if (b < challengeBondMin) b = challengeBondMin;
        uint256 mult = lost >= 3 ? 8 : (uint256(1) << lost);
        return b * mult;
    }

    /// @dev Same verifier fee in both outcomes, so the verifier has no reason to prefer one verdict.
    function verifierFee(uint256 bond) public view returns (uint256) {
        return (bond * verifierShareBps) / 10000;
    }

    // ------------------------------------------------------------------ money (audit #10 / #11)
    /// @dev Pay "amount" the escrow owes to "to". A failed transfer (e.g. USDC blocklist) never reverts: the amount
    /// stays owed and is credited to "to" for withdrawCredit.
    function _send(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, bytes memory data) = address(token).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (ok && (data.length == 0 || (data.length == 32 && abi.decode(data, (bool))))) {
            owed -= amount;
        } else {
            credits[to] += amount;
            emit Credited(to, amount);
        }
    }

    /// @dev Pull "amount" from "from" into the escrow and count it as owed.
    function _pull(address from, uint256 amount) internal {
        owed += amount;
        token.safeTransferFrom(from, address(this), amount);
    }

    /// @dev Slash "amount" of a wallet's stake INTO the escrow, then pay it out with _send (so a blocklisted
    /// recipient cannot block the dispute). Returns what was actually taken.
    function _slashTo(address wallet, uint256 amount, address to) internal returns (uint256 taken) {
        if (amount == 0) return 0;
        taken = registry.slash(wallet, amount, address(this));
        owed += taken;
        _send(to, taken);
    }

    function _payTip(uint256 tip) internal {
        if (tip > 0) {
            tipsPaid += tip;
            _send(tipRecipient, tip);
        }
    }

    /// @dev Every way a job ends goes through here: sets the final status and releases the provider's deposit lock.
    function _end(uint256 id, Job storage j, JobStatus st) internal {
        // SWEEP-C2: the deposit is locked at commit, so only a committed / challenged job holds a lock to release.
        bool held = j.status == JobStatus.Committed || j.status == JobStatus.Challenged;
        j.status = st;
        uint256 d = terms[id].deposit;
        if (d > 0 && held) {
            terms[id].deposit = 0;
            registry.unlock(j.provider, d);
        }
    }

    /// @dev Pay the provider the job amount minus the tip (and the tip to tipRecipient).
    function _payProvider(Job storage j) internal returns (uint256 net, uint256 tip) {
        tip = tipOf(j.amount, j.tipBps);
        net = j.amount - tip;
        reputation.record(j.provider, 0, net);
        _payTip(tip);
        _send(j.provider, net);
    }

    // ------------------------------------------------------------------ C-16: sequencer downtime grace
    /// @dev hold = the sequencer is down, or came back less than SEQUENCER_GRACE ago; since = when that status began.
    /// No feed, a reverting feed or an unset round never holds anything (a broken feed must not freeze funds).
    function _seq() internal view returns (bool hold, uint256 since) {
        address f = sequencerFeed;
        if (f == address(0)) return (false, 0);
        try ISequencerFeed(f).latestRoundData() returns (uint80, int256 answer, uint256 startedAt, uint256, uint80) {
            if (startedAt > block.timestamp) return (false, 0); // RT2-03: a status that starts in the future is a bad feed
            if (answer != 0 || block.timestamp < startedAt + SEQUENCER_GRACE) return (true, startedAt);
        } catch {}
        return (false, 0);
    }

    /// @dev Is a window ending at "end" still open? Yes before it ends; after it, only during an outage or its grace,
    /// and only if it closed at most SEQUENCER_GRACE before the current status began (outages up to 1 h fully covered).
    function _open(uint256 end) internal view returns (bool) {
        if (block.timestamp <= end) return true;
        if (block.timestamp > end + MAX_SEQ_HOLD) return false; // RT2-03
        (bool hold, uint256 since) = _seq();
        return hold && end + SEQUENCER_GRACE >= since;
    }

    /// @dev Expiry actions (finalize, refund, verifier timeout, session expiry) wait for the outage and its grace.
    function _noHold(uint256 deadline) internal view {
        require(!_holdAt(deadline), "sequencer grace");
    }

    /// @dev RT2-03: an expiry action for a deadline is held only while the sequencer holds AND within MAX_SEQ_HOLD of it.
    function _holdAt(uint256 deadline) internal view returns (bool hold) {
        if (block.timestamp > deadline + MAX_SEQ_HOLD) return false;
        (hold,) = _seq();
    }

    function _seedSet() internal {
        pendingDraws += 1;
        lastSeedBlock = block.number;
    }

    function _recover(bytes32 structHash, bytes calldata sig) internal view returns (address) {
        return _recoverDigest(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash)), sig);
    }

    function _recoverDigest(bytes32 digest, bytes calldata sig) internal pure returns (address) {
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
