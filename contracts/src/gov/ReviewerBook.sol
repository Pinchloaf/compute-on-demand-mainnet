// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, SafeTransfer} from "../IERC20.sol";
import {ISnapshotGov, IRegistryGov} from "./IGovCore.sol";

interface IGovView {
    function reviewWindow(bytes32 id) external view returns (uint64 reviewEnd, uint64 voteEnd, uint64 lifeEnd);
    function batchOf(bytes32 id) external view returns (bytes32);
    function flagWindow() external view returns (uint256);
    function times(uint256 i) external view returns (uint256);
    function registry0() external view returns (address);
    function meta(bytes32 id) external view returns (address proposer, uint64 snap, uint8 cls);
    function guardianActive() external view returns (bool);
}

interface IHuntGov {
    function extendForHunt(bytes32 id) external;
    function extendLate(bytes32 id) external;
}

/// @title ReviewerBook - reviewer deposits, commit-reveal attestations, fees and slashing (lane G, design 2.5).
/// @notice A result is a bit vector from fixed, versioned deterministic programs (toolsHash). ALL_PASS means every
/// check passed. Attestations are committed during the review window and revealed after it, so a lazy reviewer
/// cannot copy another one (the commit binds the reviewer address). Reviewers who attested pass on a proposal that
/// a class F vote later flags are slashed; proveMismatch slashes without a vote.
/// REDTEAM-1 fixes: reviewers are aged verifiers (RT1-04/RT1-12), deposits lock at commit (RT1-03), no review slot cap
/// (RT1-04), one canonical build hash (RT1-01/02), hunts are commit-reveal with per-hunter limits (RT1-05), a challenge
/// needs a confirmed replayable proof from 3 independent reviewers (RT2-01/RT1-12), the canary key dies with the
/// guardian (RT2-02), settings reviews drop the family rule (RT3-04).
contract ReviewerBook {
    using SafeTransfer for IERC20;

    uint32 public constant ALL_PASS = (1 << 10) - 1; // the 10 checks of design 4.2
    uint256 public constant SLASH_LOOP = 16; // reviewers slashed inside a flag / canary call; the rest via slashPasser
    uint256 public constant MIN_REVIEWS = 3;
    uint256 public constant MIN_FAMILIES = 2;
    uint8 internal constant STAKE_AGE = 1; // Governor.times index
    uint8 internal constant CLS_S = 1;
    bytes4 public constant ENDORSE = bytes4(keccak256("endorse(uint8,uint64,uint32,uint32,bytes32,bytes32,bytes32,bytes32[])"));

    struct Review {
        bytes32 commit;
        uint32 bits;
        uint8 family;
        bool revealed;
        bool slashed;
        bool paid;
        bytes32 buildHash;
        bytes32 evidenceHash;
    }

    struct Tally {
        uint8 passN;
        uint8 failN;
        uint8 evidenceFails;
        uint8 revokeN; // A4-03: passes turned into proof confirmations by revokePass
        uint32 families; // bitmask of tool families among pass reveals
        uint128 fee;
        address[] reviewers;
    }

    IERC20 public immutable token;
    uint256 public immutable minDeposit;
    address public admin;
    address public governor;
    ISnapshotGov public snapshot;
    address public tip;
    address public canaryKey; // guardian while it exists (design 4.5); dead once the Governor's guardian is gone (RT2-02)
    mapping(address => uint256) public deposit;
    mapping(address => uint256) public lockedUntil;
    mapping(bytes32 => mapping(address => Review)) public reviews;
    mapping(bytes32 => Tally) internal _t;
    mapping(bytes32 => uint256) public canaryCommit; // commitment => time posted (RT2-02: must predate the proposal)
    mapping(bytes32 => address) public slashTo; // proposal => who receives half of each passer's deposit (flag / canary)

    event Deposited(address indexed r, uint256 amount);
    event Withdrawn(address indexed r, uint256 amount);
    event Committed(bytes32 indexed id, address indexed r);
    event Revealed(bytes32 indexed id, address indexed r, uint32 bits, uint8 family, bytes32 buildHash, bytes32 evidenceHash);
    event Slashed(bytes32 indexed id, address indexed r, uint256 amount, address to);
    event CanaryRevealed(bytes32 indexed id);
    event HuntCommitted(bytes32 indexed id, address indexed hunter, bytes32 c);
    event Hunted(bytes32 indexed id, address indexed hunter, bytes32 proofHash, bytes ref);
    event HuntConfirmed(bytes32 indexed id, bytes32 proofHash, uint128 bounty);
    event HuntPaid(bytes32 indexed id, bytes32 proofHash, address to, uint256 amount, bool valid);

    // ------------------------------------------------------------------ G-10 bounty hunters (design 4.7)
    uint256 public constant HUNT_CONFIRMS = 3; // RT2-01: a reviewer quorum of independent aged reviewers re-ran the proof
    uint256 public constant MAX_HUNTS = 2; // RT1-05: per hunter and proposal (no global slot cap to squat)
    uint256 public constant BOUNTY_BPS = 5000; // of the review fee, reserved the moment a proof is confirmed
    struct Hunt {
        address hunter;
        uint128 bond;
        bool paid;
    }
    mapping(bytes32 => mapping(bytes32 => Hunt)) public hunts; // proposal => proofHash => hunt
    mapping(bytes32 => mapping(bytes32 => uint8)) public huntConfirms;
    mapping(bytes32 => uint256) public huntCount; // A8-01: uint8 overflowed at 255 hunts and blocked every later hunt()
    mapping(bytes32 => mapping(address => uint8)) public huntsOf; // proposal => hunter => hunts
    mapping(bytes32 => uint256) public huntCommitAt; // keccak256(id, hunter, proofHash, salt) => block number
    mapping(bytes32 => bytes32) public huntWinner; // A10-01: the leading confirmed proof (highest huntConfirms >= HUNT_CONFIRMS)
    mapping(bytes32 => uint128) public huntBounty;

    constructor(IERC20 token_, uint256 minDeposit_) {
        token = token_;
        minDeposit = minDeposit_;
        admin = msg.sender;
    }

    function bootstrap(address governor_, address snapshot_, address tip_, address canaryKey_) external {
        require(msg.sender == admin && governor_ != address(0), "bootstrap");
        governor = governor_;
        snapshot = ISnapshotGov(snapshot_);
        tip = tip_;
        canaryKey = canaryKey_;
        admin = address(0);
    }

    // ------------------------------------------------------------------ deposits
    function depositFor(uint256 amount) external {
        token.safeTransferFrom(msg.sender, address(this), amount);
        deposit[msg.sender] += amount;
        emit Deposited(msg.sender, amount);
    }

    /// @notice Locked from the first commit until every attested proposal has ended plus the flag window (RT1-03).
    function withdraw(uint256 amount) external {
        require(block.timestamp >= lockedUntil[msg.sender], "deposit locked");
        deposit[msg.sender] -= amount;
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice RT1-04 / RT1-12: a reviewer (and a hunt confirmer) is a verifier whose stake >= the verifier stake has been in
    /// place for the stake age - the same aged power that votes. Dust or fresh wallets cannot review.
    function eligible(address r) public view returns (bool) {
        uint256 age = IGovView(governor).times(STAKE_AGE);
        if (block.timestamp < age) return false;
        return snapshot.minStakeOver(r, block.timestamp - age, block.timestamp) >= IRegistryGov(IGovView(governor).registry0()).verifierStake();
    }

    function _lock(address r, bytes32 id) private {
        (,, uint64 lifeEnd) = IGovView(governor).reviewWindow(id);
        uint256 lu = uint256(lifeEnd) + IGovView(governor).flagWindow();
        if (lu > lockedUntil[r]) lockedUntil[r] = lu;
    }

    // ------------------------------------------------------------------ bounty hunters (G-10)
    /// @notice The bond an unconfirmed proof loses (one reviewer deposit).
    function huntBond() public view returns (uint256) {
        return minDeposit;
    }

    /// @notice RT1-05 step 1: commit keccak256(abi.encode(id, hunter, proofHash, salt)) during the review window. The proof
    /// hash stays private until the reveal, and the reveal must come in a later block, so it cannot be front-run.
    function huntCommit(bytes32 id, bytes32 c) external {
        (uint64 reviewEnd,,) = IGovView(governor).reviewWindow(id);
        require(block.timestamp < reviewEnd, "hunt closed");
        require(huntCommitAt[c] == 0, "committed");
        huntCommitAt[c] = block.number;
        emit HuntCommitted(id, msg.sender, c);
    }

    function huntCommitHash(bytes32 id, address hunter, bytes32 proofHash, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(id, hunter, proofHash, salt));
    }

    /// @notice Step 2: reveal the hash of a REPLAYABLE proof (a failing forge test, or an exploit tx trace that a reviewer can
    /// re-run from the commit) during the review window. No model opinion counts: the proof is confirmed only when
    /// HUNT_CONFIRMS independent aged reviewers re-ran it with the deterministic programs and revealed a fail whose
    /// evidenceHash is this proofHash. ref (an off-chain pointer: git commit, IPFS or URL) is only emitted.
    function hunt(bytes32 id, bytes32 proofHash, bytes32 salt, bytes calldata ref) external {
        (uint64 reviewEnd,,) = IGovView(governor).reviewWindow(id);
        require(block.timestamp < reviewEnd, "hunt closed");
        uint256 at = huntCommitAt[huntCommitHash(id, msg.sender, proofHash, salt)];
        require(at != 0 && at < block.number, "no earlier hunt commit");
        require(proofHash != 0 && hunts[id][proofHash].hunter == address(0), "duplicate proof");
        require(huntsOf[id][msg.sender] < MAX_HUNTS, "hunt limit per hunter");
        huntsOf[id][msg.sender]++;
        huntCount[id]++;
        uint256 bond = huntBond();
        hunts[id][proofHash] = Hunt(msg.sender, uint128(bond), false);
        token.safeTransferFrom(msg.sender, address(this), bond);
        emit Hunted(id, msg.sender, proofHash, ref);
    }

    /// @notice Pay out a hunt: confirmed -> the bond back (plus the bounty for the leading confirmed proof of the proposal);
    /// not confirmed by the end of the vote -> the bond goes to the tip wallet (spam deterrent). Once per proof.
    /// RT2-01: the bounty is the hunter's whole reward (half the review fee): it never exceeds what the honest side paid.
    function claimHunt(bytes32 id, bytes32 proofHash) external {
        Hunt storage h = hunts[id][proofHash];
        require(h.hunter != address(0) && !h.paid, "no hunt");
        (, uint64 voteEnd,) = IGovView(governor).reviewWindow(id);
        bool valid = huntConfirms[id][proofHash] >= HUNT_CONFIRMS;
        require(block.timestamp >= voteEnd, "pending"); // A2-06: the outcome (challenged or not) is final only after the vote
        h.paid = true;
        uint256 pay = h.bond;
        if (!valid) {
            token.safeTransfer(tip, pay);
            emit HuntPaid(id, proofHash, tip, pay, false);
            return;
        }
        // A2-06: the bounty is paid only if the proof actually challenged the proposal (confirmers outnumber passers)
        if (huntWinner[id] == proofHash && challenged(id)) pay += huntBounty[id];
        token.safeTransfer(h.hunter, pay);
        emit HuntPaid(id, proofHash, h.hunter, pay, true);
    }

    function huntConfirmed(bytes32 id) external view returns (bool) {
        return huntWinner[id] != 0;
    }

    function huntHunter(bytes32 id) external view returns (address) {
        return hunts[id][huntWinner[id]].hunter;
    }

    // ------------------------------------------------------------------ attestations
    function commit(bytes32 id, bytes32 h) external {
        (uint64 reviewEnd,,) = IGovView(governor).reviewWindow(id);
        require(block.timestamp < reviewEnd, "review closed");
        require(deposit[msg.sender] >= minDeposit, "no reviewer deposit");
        require(eligible(msg.sender), "not an aged verifier");
        (address proposer,,) = IGovView(governor).meta(id);
        require(msg.sender != proposer, "proposer cannot review");
        require(reviews[id][msg.sender].commit == 0, "committed");
        _t[id].reviewers.push(msg.sender);
        reviews[id][msg.sender].commit = h;
        _lock(msg.sender, id); // RT1-03: at risk from the commit on
        emit Committed(id, msg.sender);
    }

    function commitHash(bytes32 id, address r, uint32 bits, uint8 family, bytes32 buildHash, bytes32 evidenceHash, bytes32 salt) public pure virtual returns (bytes32) {
        return keccak256(abi.encode(id, r, bits, family, buildHash, evidenceHash, salt));
    }

    function reveal(bytes32 id, uint32 bits, uint8 family, bytes32 buildHash, bytes32 evidenceHash, bytes32 salt) external {
        (uint64 reviewEnd, uint64 voteEnd,) = IGovView(governor).reviewWindow(id);
        require(block.timestamp >= reviewEnd && block.timestamp < voteEnd, "not reveal time");
        Review storage v = reviews[id][msg.sender];
        require(v.commit != 0 && !v.revealed && !v.slashed, "no commit");
        require(v.commit == commitHash(id, msg.sender, bits, family, buildHash, evidenceHash, salt), "reveal mismatch");
        require(family < 32, "family");
        require(deposit[msg.sender] >= minDeposit, "deposit below minimum"); // RT1-03
        v.revealed = true;
        v.bits = bits;
        v.family = family;
        v.buildHash = buildHash;
        v.evidenceHash = evidenceHash;
        Tally storage t = _t[id];
        if (bits == ALL_PASS) {
            t.passN++;
            t.families |= uint32(1) << family;
        } else {
            t.failN++;
            if (evidenceHash != 0) {
                t.evidenceFails++;
                _confirm(id, t, evidenceHash);
            }
            _huntExtend(id, t);
            IHuntGov(governor).extendLate(id); // RT1-12: a fail in the last SWING extends voting (never reverts)
        }
        _lock(msg.sender, id);
        emit Revealed(id, msg.sender, bits, family, buildHash, evidenceHash);
    }

    /// @dev RT2-01: only an independent reviewer (not the hunter, not the proposer) confirms a registered proof.
    function _confirm(bytes32 id, Tally storage t, bytes32 proof) private {
        address h = hunts[id][proof].hunter;
        if (h == address(0) || h == msg.sender) return;
        (address proposer,,) = IGovView(governor).meta(id);
        if (msg.sender == proposer) return;
        // A10-01: track the leading confirmed proof (max huntConfirms >= HUNT_CONFIRMS) rather than locking on the first to hit 3.
        uint8 c = ++huntConfirms[id][proof];
        bytes32 w = huntWinner[id];
        if (c >= HUNT_CONFIRMS && (w == 0 || c > huntConfirms[id][w])) {
            huntWinner[id] = proof;
            if (w == 0) {
                huntBounty[id] = uint128((uint256(t.fee) * BOUNTY_BPS) / 10_000); // A2-06: taken out of the fee pool only if the challenge stands at the end
            }
            emit HuntConfirmed(id, proof, huntBounty[id]);
        }
    }

    /// @dev A3-07a + A5-03: the one-shot hunt extension fires only once the challenge is FINAL: the winner's confirmations
    /// outnumber the passes revealed so far PLUS every reviewer that has not revealed yet (each could still reveal a pass).
    /// Reveal order no longer matters: colluders revealing first cannot fire it on a transient challenge. Revokes only
    /// lower passN, so a challenge that is final stays final.
    function _huntExtend(bytes32 id, Tally storage t) private {
        bytes32 w = huntWinner[id];
        if (w != 0 && huntConfirms[id][w] > t.reviewers.length - t.failN) IHuntGov(governor).extendForHunt(id);
    }

    /// @notice A3-07b: a reviewer that revealed a pass may, before the vote ends, turn it into a fail that confirms a
    /// registered hunt proof (it re-ran the proof and the bug is real). Late-found bugs no longer need confirmers to
    /// outnumber every passer that missed them: the passers can switch sides.
    function revokePass(bytes32 id, bytes32 proofHash) external {
        (uint64 reviewEnd, uint64 voteEnd,) = IGovView(governor).reviewWindow(id);
        require(block.timestamp >= reviewEnd && block.timestamp < voteEnd, "not reveal time");
        Review storage v = reviews[id][msg.sender];
        require(v.revealed && !v.slashed && v.bits == ALL_PASS, "no pass");
        require(proofHash != 0 && hunts[id][proofHash].hunter != address(0), "no such proof");
        v.bits = 0;
        v.evidenceHash = proofHash;
        Tally storage t = _t[id];
        t.passN--;
        t.revokeN++;
        t.failN++;
        t.evidenceFails++;
        _confirm(id, t, proofHash);
        _huntExtend(id, t);
        IHuntGov(governor).extendLate(id);
        emit Revealed(id, msg.sender, 0, v.family, v.buildHash, proofHash);
    }

    /// @notice Review quorum: >= 3 distinct aged reviewers passed; contract-set and meta proposals also need >= 2 tool
    /// families (RT3-04: settings batches have one deterministic decoder, so the family rule only applies to code).
    /// A4-03: a revoked pass leaves the review quorum only when the proof it confirms actually challenges at the end
    /// (confirmers outnumber the remaining passers). A revoke citing a junk or unconfirmed proof costs the revoker its
    /// fee share (it is a fail now) but cannot veto an approved proposal at the last second.
    function reviewOk(bytes32 id) external view virtual returns (bool) {
        Tally storage t = _t[id];
        (,, uint8 cls) = IGovView(governor).meta(id);
        return uint256(t.passN) + (challenged(id) ? 0 : t.revokeN) >= MIN_REVIEWS && (cls == CLS_S || _popcount(t.families) >= MIN_FAMILIES);
    }

    /// @notice RT2-01 / RT1-12: the vote needs the next stricter class only when a replayable proof (hunt, with a bond) was
    /// confirmed by HUNT_CONFIRMS independent aged reviewers. A bare evidence fail no longer bumps the class for free.
    /// A2-06: and only while its confirmers outnumber the reviewers who revealed a pass (a 3 v 3 tie is not a challenge).
    function challenged(bytes32 id) public view returns (bool) {
        bytes32 w = huntWinner[id];
        return w != 0 && huntConfirms[id][w] > _t[id].passN;
    }

    /// @notice Every reviewer that revealed failed it (bond spam rule, design 4.4).
    function allFailed(bytes32 id) external view returns (bool) {
        Tally storage t = _t[id];
        return t.failN > 0 && t.passN == 0;
    }

    function tally(bytes32 id) external view returns (uint8 passN, uint8 failN, uint8 evidenceFails, uint32 families, uint128 fee, uint256 reviewers) {
        Tally storage t = _t[id];
        return (t.passN, t.failN, t.evidenceFails, t.families, t.fee, t.reviewers.length);
    }

    function _popcount(uint32 x) private pure returns (uint256 n) {
        for (; x != 0; x &= x - 1) ++n;
    }

    // ------------------------------------------------------------------ fees
    /// @notice The Governor has moved the proposer's review fee here (proposer -> book) at proposal time.
    function fund(bytes32 id, uint256 amount) external {
        require(msg.sender == governor, "not governor");
        _t[id].fee += uint128(amount);
    }

    /// @notice After the vote, reviewers whose revealed result matches the canonical (majority) result share the fee.
    function claimFee(bytes32 id) external {
        (, uint64 voteEnd,) = IGovView(governor).reviewWindow(id);
        require(block.timestamp >= voteEnd, "vote running");
        Review storage v = reviews[id][msg.sender];
        Tally storage t = _t[id];
        require(v.revealed && !v.paid && !v.slashed, "nothing to claim");
        bool canonicalPass = t.passN >= t.failN; // A2-06: on a tie the passers are canonical
        require((v.bits == ALL_PASS) == canonicalPass, "not canonical");
        v.paid = true;
        uint256 pool = t.fee - (challenged(id) ? huntBounty[id] : 0);
        uint256 share = pool / (canonicalPass ? t.passN : t.failN);
        token.safeTransfer(msg.sender, share);
    }

    /// @notice RT1-03: a reviewer that committed but never revealed loses a quarter of the minimum deposit to the tip wallet.
    function penalizeNoReveal(bytes32 id, address r) external {
        (, uint64 voteEnd,) = IGovView(governor).reviewWindow(id);
        require(block.timestamp >= voteEnd, "vote running");
        Review storage v = reviews[id][r];
        require(v.commit != 0 && !v.revealed && !v.slashed, "nothing to penalize");
        v.slashed = true;
        uint256 a = minDeposit / 4;
        if (a > deposit[r]) a = deposit[r];
        deposit[r] -= a;
        if (a != 0) token.safeTransfer(tip, a);
        emit Slashed(id, r, a, tip);
    }

    // ------------------------------------------------------------------ slashing
    /// @notice A class F flag passed: every reviewer that attested pass loses its deposit, 50% flagger, 50% tip. The first
    /// SLASH_LOOP reviewers are slashed here (bounded gas inside the timelock call); anyone slashes the rest via slashPasser.
    function slashPassers(bytes32 id, address flagger) external {
        require(msg.sender == governor, "not governor");
        _slashAll(id, flagger);
    }

    function _slashAll(bytes32 id, address to) private {
        slashTo[id] = to;
        address[] storage rs = _t[id].reviewers;
        uint256 n = rs.length < SLASH_LOOP ? rs.length : SLASH_LOOP;
        for (uint256 i; i < n; ++i) _slashPass(id, rs[i], to);
    }

    /// @notice Pull path for reviewers beyond the first SLASH_LOOP of a flagged or canaried proposal.
    function slashPasser(bytes32 id, address r) external {
        address to = slashTo[id];
        require(to != address(0), "not flagged");
        Review storage v = reviews[id][r];
        require(v.revealed && v.bits == ALL_PASS && !v.slashed, "not a pass");
        _slash(id, r, to);
    }

    function _slashPass(bytes32 id, address r, address to) private {
        Review storage v = reviews[id][r];
        if (v.revealed && v.bits == ALL_PASS && !v.slashed) _slash(id, r, to);
    }

    /// @notice The one canonical build hash of a batch (RT1-02): keccak256(abi.encode(bytes32[])) over the initcode hashes of
    /// every kind-1 (contract set) endorse action, in batch order. node/src/gov/reviewer.js reports exactly this value.
    function canonicalBuildHash(bytes[] calldata datas) public pure returns (bytes32) {
        uint256 n;
        for (uint256 i; i < datas.length; ++i) n += _initHashes(datas[i]).length;
        if (n == 0) return bytes32(0);
        bytes32[] memory all = new bytes32[](n);
        uint256 k;
        for (uint256 i; i < datas.length; ++i) {
            bytes32[] memory h = _initHashes(datas[i]);
            for (uint256 j; j < h.length; ++j) all[k++] = h[j];
        }
        return keccak256(abi.encode(all));
    }

    /// @dev initcode hashes of a kind-1 endorse action; empty for anything else.
    function _initHashes(bytes calldata d) private pure returns (bytes32[] memory h) {
        if (d.length < 4 || bytes4(d[:4]) != ENDORSE) return h;
        uint8 kind;
        (kind,,,,,,, h) = abi.decode(d[4:], (uint8, uint64, uint32, uint32, bytes32, bytes32, bytes32, bytes32[]));
        if (kind != 1) return new bytes32[](0);
    }

    /// @notice No vote needed: a reviewer attested pass for a build hash other than the canonical one of the batch being
    /// endorsed. RT1-01: actionIndex must be a contract-set endorsement, and the comparison uses the whole batch.
    function proveMismatch(bytes32 id, address r, address[] calldata targets, bytes[] calldata datas, uint256 actionIndex) external {
        require(keccak256(abi.encode(targets, datas)) == IGovView(governor).batchOf(id), "batch");
        Review storage v = reviews[id][r];
        require(v.revealed && v.bits == ALL_PASS && !v.slashed, "not a pass");
        require(actionIndex < datas.length && _initHashes(datas[actionIndex]).length != 0, "not a contract set");
        require(canonicalBuildHash(datas) != v.buildHash, "hashes match");
        _slash(id, r, msg.sender);
    }

    /// @notice Canaries (design 4.5): the canary key posts keccak256(batchHash, salt) beforehand, then proposes the
    /// known-bad release from an ordinary wallet; after the reveal window it opens the commitment. RT2-02: only while
    /// the Governor's guardian is active (not expired, not renounced).
    function postCanary(bytes32 c) external {
        _canaryGate();
        require(canaryCommit[c] == 0, "posted");
        canaryCommit[c] = block.timestamp;
    }

    function _canaryGate() private view {
        require(msg.sender == canaryKey && canaryKey != address(0) && IGovView(governor).guardianActive(), "not canary key");
    }

    function revealCanary(bytes32 id, bytes32 salt) external {
        _canaryGate();
        bytes32 c = keccak256(abi.encode(IGovView(governor).batchOf(id), salt));
        uint256 at = canaryCommit[c];
        (, uint64 snap,) = IGovView(governor).meta(id);
        require(at != 0 && at <= snap, "no canary"); // RT2-02: posted before the proposal existed
        delete canaryCommit[c];
        ICanaryGov(governor).cancelCanary(id);
        _slashAll(id, tip);
        emit CanaryRevealed(id);
    }

    function _slash(bytes32 id, address r, address to) internal virtual {
        reviews[id][r].slashed = true;
        uint256 a = deposit[r];
        deposit[r] = 0;
        if (a == 0) return;
        uint256 half = a / 2;
        token.safeTransfer(to, half);
        token.safeTransfer(tip, a - half);
        emit Slashed(id, r, a, to);
    }
}

interface ICanaryGov {
    function cancelCanary(bytes32 id) external;
}
