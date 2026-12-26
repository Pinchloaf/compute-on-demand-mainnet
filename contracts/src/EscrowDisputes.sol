// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./IERC20.sol";
import {ProviderRegistry} from "./ProviderRegistry.sol";
import {Reputation} from "./Reputation.sol";
import {EscrowBase} from "./EscrowBase.sol";

/// @title EscrowDisputes - the challenge / verifier-draw / verdict code of JobEscrow, run ONLY by delegatecall from
/// the JobEscrow that created it (same storage layout via EscrowBase). Called directly it refuses every action.
/// @notice Challenges: inside the job's dispute window the buyer posts a bond. The verifier is drawn in a LATER block
/// (assignVerifier, anyone) from the blockhash of the seed block, among staked providers with the job's capability
/// whose eligibility predates the challenge by verifierMinAge; its cover is locked. Loser pays; the verifier fee is
/// the same whichever way it rules. The losing side may appeal in VerdictAppeals (2-of-3, audit #1).
///  Audit #9 (2026-12-12): no verifier available is no longer a free refund. The challenge always goes ahead; an
///  empty draw is retried (fresh seed each block) until the job's verifyWindow after the challenge has passed, then
///  the job is split 50/50 (buyer gets its bond back). Verifier silent maxVerifierAttempts times -> 50/50.
///  C-05 (lane C 2026-12-12): nobody draws within 256 blocks of a seed (blockhash gone) -> the same rule as an empty
///  draw: re-seeded while the job's verifyWindow after the challenge is open, then 50/50. An offline buyer (or a provider
///  that simply waits) can no longer turn a challenge into a provider win.
contract EscrowDisputes is EscrowBase {
    address private immutable _self;

    constructor(IERC20 token_, ProviderRegistry registry_, Reputation reputation_) EscrowBase(msg.sender, token_, registry_, reputation_) {
        _self = address(this);
    }

    modifier delegated() {
        require(address(this) != _self, "delegatecall only");
        _;
    }

    function challenge(uint256 id) external delegated nonReentrant {
        Job storage j = jobs[id];
        require(msg.sender == j.buyer, "not buyer");
        require(j.status == JobStatus.Committed && _open(j.committedAt + terms[id].disputeWindow), "cannot challenge");
        require(disputable[id], "provider has no deposit: job not disputable");
        (, uint64 lost, uint64 lastAt) = reputation.buyers(msg.sender);
        require(lost == 0 || block.timestamp >= uint256(lastAt) + uint256(challengeCooldown) * lost, "challenge cooldown");
        uint256 n = registry.poolSize();
        require(n <= type(uint32).max, "pool");
        uint256 bond = bondFor(msg.sender, j.amount);
        require(bond <= type(uint128).max, "bond");
        j.status = JobStatus.Challenged;
        Challenge storage c = challenges[id];
        c.bond = uint128(bond);
        c.challengedAt = uint64(block.timestamp);
        c.poolN = uint32(n);
        c.seedBlock = uint64(block.number); // its hash is unknown while this tx runs
        _seedSet();
        _pull(msg.sender, bond);
        reputation.recordBuyer(msg.sender, 5);
        emit JobChallenged(id, msg.sender, bond);
        emit VerifierDrawPending(id, block.number, 1);
    }

    function assignVerifier(uint256 id) external delegated nonReentrant {
        Job storage j = jobs[id];
        Challenge storage c = challenges[id];
        require(j.status == JobStatus.Challenged && c.verifier == address(0) && c.seedBlock != 0, "no draw pending");
        require(block.number > c.seedBlock, "draw next block");
        bytes32 seed = blockhash(c.seedBlock);
        c.seedBlock = 0;
        pendingDraws -= 1;
        Terms storage t = terms[id];
        if (seed == bytes32(0)) {
            // RT3-01: an expired seed (nobody drew within 256 blocks, e.g. a party that peeked at drawVerifier and did not
            // like the result) costs a draw attempt; after maxVerifierAttempts the job splits 50/50 instead of re-seeding.
            c.attempts += 1;
            if (c.attempts >= maxVerifierAttempts || !_open(uint256(c.challengedAt) + t.verifyWindow)) return _split(id, j, c);
            c.seedBlock = uint64(block.number);
            _seedSet();
            emit VerifierDrawPending(id, block.number, c.attempts + 1);
            return;
        }
        // C-05: an expired seed (seed == 0) is handled like an empty draw below; it never pays the provider.
        address w = seed == bytes32(0) ? address(0) : registry.drawVerifier(
            // no block.number in the seed: whoever calls this must not be able to grind the draw block (SWEEP-C2 review)
            keccak256(abi.encode(seed, id, c.attempts + 1)), c.poolN, j.capBit, [j.buyer, j.provider, c.prevVerifier, address(0)], c.challengedAt, t.cover
        );
        if (w == address(0)) {
            // Audit #9 / C-05: keep drawing (a verifier may free up stake / come back) for a bounded window, then 50/50.
            if (_open(uint256(c.challengedAt) + t.verifyWindow)) {
                c.seedBlock = uint64(block.number);
                _seedSet();
                emit VerifierDrawPending(id, block.number, c.attempts + 1);
                return;
            }
            return _split(id, j, c);
        }
        c.attempts += 1;
        registry.lock(w, t.cover);
        c.verifier = w;
        c.verifyDeadline = uint64(block.timestamp + t.verifyWindow);
        emit VerifierAssigned(id, w, c.verifyDeadline, c.attempts);
    }

    function submitVerdict(uint256 id, bool providerCorrect, bytes32 verifierResultHash) external delegated nonReentrant {
        _verdict(id, msg.sender, providerCorrect, verifierResultHash);
    }

    function submitVerdictWithSig(uint256 id, bool providerCorrect, bytes32 verifierResultHash, bytes calldata sig) external delegated nonReentrant {
        address who = _recover(keccak256(abi.encode(VERDICT_TYPEHASH, id, providerCorrect, verifierResultHash)), sig);
        _verdict(id, who, providerCorrect, verifierResultHash);
    }

    function _verdict(uint256 id, address who, bool providerCorrect, bytes32 verifierResultHash) private {
        Job storage j = jobs[id];
        Challenge storage c = challenges[id];
        require(j.status == JobStatus.Challenged, "not challenged");
        require(who == c.verifier && who != address(0) && _open(c.verifyDeadline), "not the verifier / too late");
        emit Verdict(id, who, providerCorrect, verifierResultHash);
        reputation.recordBuyer(who, 6);
        // The verdict settles the job now; the losing side can appeal it in VerdictAppeals for the job's appealWindow,
        // and the verifier's cover stays locked until that contract releases or slashes it.
        verdicts[id] = VerdictRecord(who, uint64(block.timestamp), providerCorrect);
        if (providerCorrect) _buyerLoses(id, j, c);
        else _providerLoses(id, j, c);
    }

    /// @notice Verifier did not answer in time: draw another one (next block), or split 50/50 after
    /// maxVerifierAttempts. The silent verifier gets a failure on its reputation (and its cover back).
    function verifierTimeout(uint256 id) external delegated nonReentrant {
        Job storage j = jobs[id];
        Challenge storage c = challenges[id];
        require(j.status == JobStatus.Challenged && c.verifier != address(0) && block.timestamp > c.verifyDeadline, "not timed out");
        _noHold(c.verifyDeadline);
        reputation.record(c.verifier, 1, 0);
        registry.unlock(c.verifier, terms[id].cover);
        if (c.attempts < maxVerifierAttempts) {
            c.prevVerifier = c.verifier;
            c.verifier = address(0);
            c.verifyDeadline = 0;
            c.seedBlock = uint64(block.number);
            _seedSet();
            emit VerifierDrawPending(id, block.number, c.attempts + 1);
        } else {
            _split(id, j, c);
        }
    }

    /// @notice Optional arbiter override (only if an arbiter is configured). Its ruling is final (no appeal).
    function arbitrate(uint256 id, bool providerCorrect) external delegated nonReentrant {
        require(arbiter != address(0) && msg.sender == arbiter, "no arbiter");
        Job storage j = jobs[id];
        require(j.status == JobStatus.Challenged, "not challenged");
        Challenge storage c = challenges[id];
        if (c.seedBlock != 0) {
            c.seedBlock = 0;
            pendingDraws -= 1;
        }
        if (c.verifier != address(0)) registry.unlock(c.verifier, terms[id].cover);
        c.verifier = msg.sender; // arbiter collects the verifier share
        if (providerCorrect) _buyerLoses(id, j, c);
        else _providerLoses(id, j, c);
    }

    function _buyerLoses(uint256 id, Job storage j, Challenge storage c) private {
        _end(id, j, JobStatus.Resolved);
        reputation.recordBuyer(j.buyer, 4);
        (uint256 net, uint256 tip) = _payProvider(j);
        uint256 toVerifier = verifierFee(c.bond);
        uint256 rest = c.bond - toVerifier;
        _send(j.provider, rest);
        _send(c.verifier, toVerifier);
        emit JobResolved(id, 1, net + rest, 0, toVerifier, tip, 0);
    }

    function _providerLoses(uint256 id, Job storage j, Challenge storage c) private {
        uint256 d = terms[id].deposit;
        _end(id, j, JobStatus.Resolved);
        // The verifier fee comes out of the deposit locked for this job, never out of the buyer's escrow; only a fee
        // above that deposit (the buyer's bond grew with its own lost challenges) is taken from the buyer's bond.
        uint256 fee = verifierFee(c.bond);
        uint256 fromStake = _slashTo(j.provider, fee < d ? fee : d, c.verifier);
        uint256 fromBond = fee - fromStake;
        uint256 toBuyer = uint256(j.amount) + c.bond - fromBond;
        reputation.record(j.provider, 2, 0);
        reputation.recordBuyer(j.buyer, 3);
        uint256 extra;
        (,, uint64 lostCount,) = reputation.reps(j.provider);
        if (lostCount >= repeatOffenderLosses) {
            // Repeat offender: also slash up to the job amount from stake not locked for other jobs. It goes to the
            // protocol (tip recipient), never to the buyer: a forced false verdict must not pay the buyer extra (SWEEP).
            uint256 f = registry.freeStake(j.provider);
            extra = _slashTo(j.provider, j.amount < f ? j.amount : f, slashSink);
        }
        _send(c.verifier, fromBond);
        _send(j.buyer, toBuyer);
        emit JobResolved(id, 2, 0, toBuyer, fee, extra, fromStake + extra);
    }

    function _split(uint256 id, Job storage j, Challenge storage c) private {
        _end(id, j, JobStatus.Resolved);
        uint256 half = uint256(j.amount) / 2;
        uint256 tip = tipOf(half, j.tipBps);
        uint256 toBuyer = uint256(j.amount) - half + c.bond;
        _payTip(tip);
        _send(j.provider, half - tip);
        _send(j.buyer, toBuyer);
        emit JobResolved(id, 3, half - tip, toBuyer, 0, tip, 0);
    }
}
