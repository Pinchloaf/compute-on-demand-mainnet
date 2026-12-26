// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20, IERC20Permit, SafeTransfer} from "./IERC20.sol";
import {ProviderRegistry} from "./ProviderRegistry.sol";
import {Reputation} from "./Reputation.sol";
import {EscrowBase} from "./EscrowBase.sol";
import {EscrowDisputes} from "./EscrowDisputes.sol";

/// @title JobEscrow - USDC escrow for one-shot jobs and per-minute hosting sessions.
/// @notice
///  Jobs:     buyer locks amount -> provider commits keccak256(result) before the deadline ->
///            buyer releases, or anyone finalizes after the dispute window -> provider paid minus tip.
///            No commit by the deadline -> buyer refund.
///  Disputes: a job is disputable only if, at createJob, amount >= minDisputableAmount, the provider's FREE stake covers its
///            dispute deposit and at least minDisputeVerifiers third-party verifiers are eligible with free
///            stake >= the job's cover. The deposit is LOCKED at commitResult (the provider's own act: nobody else can
///            lock a provider's or verifier's stake, SWEEP-C1/C2/C3) until the job ends; a provider whose deposit is
///            no longer free cannot commit (the buyer is refunded at the deadline). A buyer that needs protection sets requireDisputable: the job then reverts
///            instead of being created without it (audit #3). challenge / assignVerifier / submitVerdict(WithSig) /
///            verifierTimeout / arbitrate run in EscrowDisputes (delegatecall, see EscrowBase); appeals in
///            VerdictAppeals (2-of-3, audit #1). Windows are snapshotted per job.
///  Sessions: unidirectional payment channel. Buyer locks a hold and signs cumulative EIP-712 vouchers. Provider
///            claims with the latest voucher; the rest of the hold is refunded. If the provider never claims, the
///            buyer gets everything back after expiry + the claim window snapshotted at open.
///  Tip:      tipBps of every provider payout goes to tipRecipient, within [MIN_TIP_BPS, MAX_TIP_BPS] = [0.5%, 10%].
///  Money:    pull payments on failure and owed-based launch cap (audit #10 / #11, see EscrowBase).
///  Gas:      createJobWithSig/openSessionWithSig + EIP-2612 permit let a buyer with zero ETH have a relayer submit its
///            signed request. E-1: the relayer may take relayFee USDC from the buyer in the same call, at most the
///            maxRelayFee the buyer signed. Unordered nonces (cancelNonce / cancelNonceWithSig).
contract JobEscrow is EscrowBase {
    using SafeTransfer for IERC20;

    /// @notice The dispute module (EscrowDisputes), created here; immutable (no upgrade path).
    address public immutable disputes;

    bytes32 public constant JOB_REQUEST_TYPEHASH = keccak256(
        "JobRequest(address buyer,address provider,uint256 amount,uint256 deadline,bytes32 specHash,uint8 capBit,bool requireDisputable,uint256 maxRelayFee,uint256 nonce,uint256 expiry)"
    );
    bytes32 public constant SESSION_REQUEST_TYPEHASH = keccak256(
        "SessionRequest(address buyer,address provider,uint256 hold,uint256 maxSeconds,bytes32 specHash,uint256 maxRelayFee,uint256 nonce,uint256 expiry)"
    );
    bytes32 public constant COMMIT_TYPEHASH = keccak256("CommitResult(uint256 id,bytes32 resultHash)");
    bytes32 public constant RELEASE_TYPEHASH = keccak256("Release(uint256 id)");
    bytes32 public constant VOUCHER_TYPEHASH = keccak256("SessionVoucher(uint256 sessionId,uint256 cumulativeAmount)");
    bytes32 public constant CLAIM_TYPEHASH = keccak256("ClaimSession(uint256 id,uint256 cumulativeAmount)");
    bytes32 public constant CANCEL_TYPEHASH = keccak256("CancelNonce(address buyer,uint256 nonce)");
    bytes32 private immutable _CACHED_DOMAIN;
    uint256 private immutable _CACHED_CHAIN;

    constructor(address owner_, IERC20 token_, ProviderRegistry registry_, Reputation reputation_, address tipRecipient_, uint16 tipBps_, address arbiter_)
        EscrowBase(owner_, token_, registry_, reputation_)
    {
        require(tipBps_ <= MAX_TIP_BPS, "tip above cap");
        require(tipBps_ >= MIN_TIP_BPS, "tip below floor");
        require(tipRecipient_ != address(0), "tip recipient=0");
        tipRecipient = tipRecipient_;
        slashSink = tipRecipient_;
        tipBps = tipBps_;
        arbiter = arbiter_;
        disputes = address(new EscrowDisputes(token_, registry_, reputation_));
        _CACHED_CHAIN = block.chainid;
        _CACHED_DOMAIN = _buildDomain();
        emit TipConfig(tipRecipient_, tipBps_);
    }

    /// @dev Recomputed if the chain id changes (fork), so signatures never replay across chains.
    function DOMAIN_SEPARATOR() public view override returns (bytes32) {
        return block.chainid == _CACHED_CHAIN ? _CACHED_DOMAIN : _buildDomain();
    }

    // ------------------------------------------------------------------ dispute flow (EscrowDisputes)
    function challenge(uint256) external { _fwd(); }
    function assignVerifier(uint256) external { _fwd(); }
    function submitVerdict(uint256, bool, bytes32) external { _fwd(); }
    function submitVerdictWithSig(uint256, bool, bytes32, bytes calldata) external { _fwd(); }
    function verifierTimeout(uint256) external { _fwd(); }
    function arbitrate(uint256, bool) external { _fwd(); }

    /// @dev Run the same call in EscrowDisputes against this contract's storage and pass its result/revert through.
    function _fwd() private {
        address m = disputes;
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, 0, calldatasize())
            let ok := delegatecall(gas(), m, p, calldatasize(), 0, 0)
            returndatacopy(p, 0, returndatasize())
            if iszero(ok) { revert(p, returndatasize()) }
            return(p, returndatasize())
        }
    }

    // ------------------------------------------------------------------ owner config
    function setTip(address recipient, uint16 bps) external onlyOwner {
        require(bps <= MAX_TIP_BPS, "tip above cap");
        require(bps >= MIN_TIP_BPS, "tip below floor");
        require(recipient != address(0), "recipient=0");
        tipRecipient = recipient;
        tipBps = bps;
        emit TipConfig(recipient, bps);
    }

    function setWindows(uint64 disputeWindow_, uint64 verifyWindow_, uint64 claimWindow_, uint64 challengeCooldown_) external onlyOwner {
        require(disputeWindow_ >= MIN_DISPUTE_WINDOW && disputeWindow_ <= MAX_DISPUTE_WINDOW, "dispute window");
        require(verifyWindow_ >= 5 minutes && verifyWindow_ <= 7 days, "verify window");
        require(claimWindow_ >= 1 hours && claimWindow_ <= 7 days, "claim window");
        require(challengeCooldown_ <= 7 days, "cooldown");
        disputeWindow = disputeWindow_;
        verifyWindow = verifyWindow_;
        claimWindow = claimWindow_;
        challengeCooldown = challengeCooldown_;
        emit WindowsSet(disputeWindow_, verifyWindow_, claimWindow_, challengeCooldown_);
    }

    function setChallengeParams(uint16 bondBps, uint128 bondMin, uint16 verifierShareBps_, uint8 maxAttempts, uint8 repeatLosses) external onlyOwner {
        // verifierShareBps <= 50%: an appeal that goes to a third verifier pays two verifier fees out of one bond.
        require(bondBps <= 5000 && verifierShareBps_ <= 5000 && maxAttempts >= 1 && maxAttempts <= 5 && repeatLosses >= 1, "bounds");
        challengeBondBps = bondBps;
        challengeBondMin = bondMin;
        verifierShareBps = verifierShareBps_;
        maxVerifierAttempts = maxAttempts;
        repeatOffenderLosses = repeatLosses;
        emit ChallengeParamsSet(bondBps, bondMin, verifierShareBps_, maxAttempts, repeatLosses);
    }

    /// @notice Raise (or lower) the launch limits. Existing jobs and sessions are not affected.
    function setLimits(uint256 maxJob, uint256 maxHold, uint256 maxBalance) external onlyOwner {
        require(maxJob > 0 && maxHold > 0 && maxBalance >= maxJob && maxBalance >= maxHold, "limits");
        maxJobAmount = maxJob;
        maxSessionHold = maxHold;
        maxEscrowBalance = maxBalance;
        emit LimitsSet(maxJob, maxHold, maxBalance);
    }

    function setPauser(address pauser_) external onlyOwner {
        pauser = pauser_;
        emit PauserSet(pauser_);
    }

    /// @notice Owner pauses or unpauses; the pauser can only pause.
    function setPaused(bool p) external {
        require(msg.sender == owner || (p && msg.sender == pauser && pauser != address(0)), "not owner/pauser");
        paused = p;
        emit PausedSet(msg.sender, p);
    }

    /// @dev Audit #11: the launch cap counts what the escrow owes, not its token balance.
    function _intake(uint256 amount, uint256 cap) private view {
        require(!paused, "paused");
        require(amount <= cap, "above launch limit");
        require(owed + amount <= maxEscrowBalance, "escrow at launch limit");
    }

    function setProviderDisputeStake(uint256 stake_) external onlyOwner {
        require(stake_ >= MIN_PROVIDER_DISPUTE_STAKE && stake_ <= type(uint128).max, "dispute stake floor");
        providerDisputeStake = stake_;
        emit ProviderDisputeStakeSet(stake_);
    }

    /// @notice Provider deposit a job of "amount" from "buyer" needs to be disputable: the larger of
    /// providerDisputeStake and the verifier fee of the buyer's current bond.
    function disputeStakeFor(address buyer, uint256 amount) public view returns (uint256) {
        uint256 fee = verifierFee(bondFor(buyer, amount));
        return fee > providerDisputeStake ? fee : providerDisputeStake;
    }

    function setMinDisputableAmount(uint256 amount) external onlyOwner {
        require(amount > 0 && amount <= 100e6, "bounds");
        minDisputableAmount = amount;
        emit MinDisputableAmountSet(amount);
    }

    function setDisputeParams(uint64 appealWindow_, uint8 minVerifiers) external onlyOwner {
        require(appealWindow_ >= 5 minutes && appealWindow_ <= 7 days && minVerifiers >= 1 && minVerifiers <= 15, "bounds"); // C-02: liveness floor up to 15
        appealWindow = appealWindow_;
        minDisputeVerifiers = minVerifiers;
        emit DisputeParamsSet(appealWindow_, minVerifiers);
    }

    /// @notice C-16: L2 Sequencer Uptime Feed (address(0) disables the downtime grace).
    function setSequencerFeed(address feed) external onlyOwner {
        sequencerFeed = feed;
        emit SequencerFeedSet(feed);
    }

    /// @notice C-16: is the sequencer down or inside the grace after an outage (expiry actions wait)?
    function sequencerHold() external view returns (bool hold) {
        (hold,) = _seq();
    }

    /// @notice RT2-03: is an expiry action for "deadline" held now (sequencer hold, bounded by MAX_SEQ_HOLD)?
    function sequencerHoldAt(uint256 deadline) external view returns (bool) {
        return _holdAt(deadline);
    }

    /// @notice C-16: does a window ending at "end" still accept calls (VerdictAppeals uses this)?
    function windowOpen(uint256 end) external view returns (bool) {
        return _open(end);
    }

    /// @notice Optional human/DAO arbiter. address(0) (default) = fully automatic challenges.
    function setArbiter(address arbiter_) external onlyOwner {
        arbiter = arbiter_;
        emit ArbiterSet(arbiter_);
    }

    // ------------------------------------------------------------------ pull payments (audit #10)
    /// @notice Pay out a payee's credited balance (a payout whose transfer failed). Anyone may call; the USDC only
    /// ever goes to the payee itself (a blocklisted payee stays blocked: no redirect around the token's blocklist).
    function withdrawCredit(address payee) external nonReentrant {
        uint256 a = credits[payee];
        require(a > 0, "no credit");
        credits[payee] = 0;
        owed -= a;
        token.safeTransfer(payee, a);
        emit CreditWithdrawn(payee, a);
    }

    // ------------------------------------------------------------------ jobs
    /// @param requireDisputable true: revert unless the job is disputable (audit #3: no silent downgrade).
    function createJob(address provider, uint256 amount, uint256 deadline, bytes32 specHash, uint8 capBit, bool requireDisputable)
        external
        nonReentrant
        returns (uint256)
    {
        return _createJob(msg.sender, provider, amount, deadline, specHash, capBit, requireDisputable);
    }

    /// @notice Gasless for the buyer: anyone submits the buyer's signed JobRequest (+ optional permit). The submitter
    /// may take relayFee <= the signed maxRelayFee in USDC from the buyer (E-1).
    function createJobWithSig(
        address buyer,
        address provider,
        uint256 amount,
        uint256 deadline,
        bytes32 specHash,
        uint8 capBit,
        bool requireDisputable,
        uint256 maxRelayFee,
        uint256 nonce,
        uint256 expiry,
        bytes calldata sig,
        uint256 relayFee,
        uint256 permitValue,
        uint256 permitDeadline,
        uint8 pv,
        bytes32 pr,
        bytes32 ps
    ) external nonReentrant returns (uint256 id) {
        require(block.timestamp <= expiry, "request expired");
        _useNonce(buyer, nonce);
        bytes32 structHash = keccak256(
            abi.encode(JOB_REQUEST_TYPEHASH, buyer, provider, amount, deadline, specHash, capBit, requireDisputable, maxRelayFee, nonce, expiry)
        );
        require(_recover(structHash, sig) == buyer, "bad buyer signature");
        if (permitValue > 0) _permit(buyer, permitValue, permitDeadline, pv, pr, ps);
        id = _createJob(buyer, provider, amount, deadline, specHash, capBit, requireDisputable);
        _relayFee(buyer, relayFee, maxRelayFee);
    }

    /// @dev E-1: the relayer's USDC fee goes straight from the buyer to the submitter (never held by the escrow).
    function _relayFee(address buyer, uint256 fee, uint256 maxFee) private {
        if (fee == 0) return;
        require(fee <= maxFee, "relay fee above max");
        token.safeTransferFrom(buyer, msg.sender, fee);
        emit RelayFeePaid(buyer, msg.sender, fee);
    }

    function cancelNonce(uint256 nonce) external {
        _useNonce(msg.sender, nonce);
    }

    function cancelNonceWithSig(address buyer, uint256 nonce, bytes calldata sig) external {
        require(_recover(keccak256(abi.encode(CANCEL_TYPEHASH, buyer, nonce)), sig) == buyer, "bad buyer signature");
        _useNonce(buyer, nonce);
    }

    function _useNonce(address buyer, uint256 nonce) private {
        require(!nonceUsed[buyer][nonce], "nonce used");
        nonceUsed[buyer][nonce] = true;
        emit NonceUsed(buyer, nonce);
    }

    /// @dev Would a job created now be disputable? Provider FREE stake covers disputeStakeFor(buyer, amount) and at
    /// least minDisputeVerifiers third-party verifiers are eligible now with free stake >= the job's cover.
    function _disputeTerms(address buyer, address provider, uint256 amount, uint8 capBit) private view returns (bool ok, uint256 need, uint256 cover, uint256 free) {
        need = disputeStakeFor(buyer, amount);
        cover = 2 * amount + 2 * bondFor(buyer, amount); // H1: judgeable value <= half the cover; a caught false verdict loses > 2x what it can win
        free = registry.freeStake(provider);
        ok = amount >= minDisputableAmount && free >= need && registry.hasVerifiers(capBit, [buyer, provider, address(0), address(0)], block.timestamp, cover, minDisputeVerifiers);
    }

    function _createJob(address buyer, address provider, uint256 amount, uint256 deadline, bytes32 specHash, uint8 capBit, bool requireDisputable)
        private
        returns (uint256 id)
    {
        require(registry.isActive(provider), "provider not registered/active");
        require(registry.hasCap(provider, capBit), "provider lacks capability");
        require(buyer != provider, "self-dealing");
        require(amount > 0 && amount <= type(uint128).max, "amount");
        require(deadline > block.timestamp && deadline <= block.timestamp + 30 days, "deadline");
        _intake(amount, maxJobAmount);
        id = nextJobId++;
        jobs[id] = Job(buyer, provider, uint128(amount), uint64(deadline), 0, tipBps, capBit, JobStatus.Funded, specHash, bytes32(0));
        Terms storage t = terms[id];
        t.disputeWindow = disputeWindow;
        t.verifyWindow = verifyWindow;
        t.appealWindow = appealWindow;
        (bool ok, uint256 need, uint256 cover, uint256 free) = _disputeTerms(buyer, provider, amount, capBit);
        require(ok || !requireDisputable, "job would not be disputable");
        if (ok) {
            disputable[id] = true;
            t.deposit = uint128(need);
            t.cover = uint128(cover); // the deposit is locked at commitResult (SWEEP-C2), not here
        }
        emit JobDisputable(id, ok, free, need);
        _pull(buyer, amount);
        emit JobCreated(id, buyer, provider, amount, deadline, specHash, tipBps, capBit);
    }

    function commitResult(uint256 id, bytes32 resultHash) external {
        _commit(id, msg.sender, resultHash);
    }

    function commitResultWithSig(uint256 id, bytes32 resultHash, bytes calldata sig) external {
        _commit(id, _recover(keccak256(abi.encode(COMMIT_TYPEHASH, id, resultHash)), sig), resultHash);
    }

    function _commit(uint256 id, address who, bytes32 resultHash) private {
        Job storage j = jobs[id];
        require(who == j.provider, "not provider");
        require(j.status == JobStatus.Funded, "not funded");
        require(_open(j.deadline), "deadline passed"); // C-16: a deadline missed during an outage is still open in the grace
        require(resultHash != bytes32(0), "empty hash");
        uint256 d = terms[id].deposit;
        if (d > 0) registry.lock(who, d); // reverts "stake not free" if the provider unstaked / used its deposit (H2)
        j.resultHash = resultHash;
        j.committedAt = uint64(block.timestamp);
        j.status = JobStatus.Committed;
        emit ResultCommitted(id, resultHash);
    }

    function release(uint256 id) external nonReentrant {
        _release(id, msg.sender);
    }

    function releaseWithSig(uint256 id, bytes calldata sig) external nonReentrant {
        _release(id, _recover(keccak256(abi.encode(RELEASE_TYPEHASH, id)), sig));
    }

    function _release(uint256 id, address who) private {
        Job storage j = jobs[id];
        require(who == j.buyer, "not buyer");
        require(j.status == JobStatus.Committed, "not committed");
        _payJob(id, j);
    }

    /// @notice Anyone can finalize once the job's dispute window has passed without a dispute.
    function finalize(uint256 id) external nonReentrant {
        Job storage j = jobs[id];
        require(j.status == JobStatus.Committed, "not committed");
        require(block.timestamp > j.committedAt + terms[id].disputeWindow, "dispute window open");
        _noHold(j.committedAt + terms[id].disputeWindow);
        _payJob(id, j);
    }

    /// @notice Buyer refund when the provider did not commit by the deadline.
    function refund(uint256 id) external nonReentrant {
        Job storage j = jobs[id];
        require(j.status == JobStatus.Funded, "not refundable");
        require(block.timestamp > j.deadline || msg.sender == j.provider, "deadline not passed");
        if (msg.sender != j.provider) _noHold(j.deadline);
        _end(id, j, JobStatus.Refunded);
        uint256 amount = j.amount;
        _send(j.buyer, amount);
        emit JobRefunded(id, amount);
    }

    /// @notice Could a dispute between buyer and provider about capBit get enough verifiers now (ignores the cover)?
    function verifierAvailable(uint8 capBit, address buyer, address provider) external view returns (bool) {
        return registry.hasVerifiers(capBit, [buyer, provider, address(0), address(0)], block.timestamp, 0, minDisputeVerifiers);
    }

    function _payJob(uint256 id, Job storage j) private {
        _end(id, j, JobStatus.Paid);
        (uint256 net, uint256 tip) = _payProvider(j);
        emit JobPaid(id, net, tip);
    }

    // ------------------------------------------------------------------ hosting sessions
    function openSession(address provider, uint256 hold, uint256 maxSeconds, bytes32 specHash) external nonReentrant returns (uint256) {
        return _openSession(msg.sender, provider, hold, maxSeconds, specHash);
    }

    function openSessionWithSig(
        address buyer,
        address provider,
        uint256 hold,
        uint256 maxSeconds,
        bytes32 specHash,
        uint256 maxRelayFee,
        uint256 nonce,
        uint256 expiry,
        bytes calldata sig,
        uint256 relayFee,
        uint256 permitValue,
        uint256 permitDeadline,
        uint8 pv,
        bytes32 pr,
        bytes32 ps
    ) external nonReentrant returns (uint256 id) {
        require(block.timestamp <= expiry, "request expired");
        _useNonce(buyer, nonce);
        bytes32 structHash = keccak256(abi.encode(SESSION_REQUEST_TYPEHASH, buyer, provider, hold, maxSeconds, specHash, maxRelayFee, nonce, expiry));
        require(_recover(structHash, sig) == buyer, "bad buyer signature");
        if (permitValue > 0) _permit(buyer, permitValue, permitDeadline, pv, pr, ps);
        id = _openSession(buyer, provider, hold, maxSeconds, specHash);
        _relayFee(buyer, relayFee, maxRelayFee);
    }

    function _openSession(address buyer, address provider, uint256 hold, uint256 maxSeconds, bytes32 specHash) private returns (uint256 id) {
        require(registry.isActive(provider), "provider not registered/active");
        require(buyer != provider, "self-dealing");
        require(hold > 0 && hold <= type(uint128).max, "hold");
        require(maxSeconds >= 60 && maxSeconds <= 7 days, "duration");
        _intake(hold, maxSessionHold);
        id = nextSessionId++;
        uint64 exp = uint64(block.timestamp + maxSeconds);
        sessions[id] = Session(buyer, provider, uint128(hold), exp, tipBps, SessionStatus.Open, specHash);
        sessionClaimWindow[id] = claimWindow;
        _pull(buyer, hold);
        emit SessionOpened(id, buyer, provider, hold, exp, specHash, tipBps);
    }

    /// @notice Buyer ends a session early: the provider then has the session's claim window to claim.
    function requestClose(uint256 id) external {
        Session storage s = sessions[id];
        require(msg.sender == s.buyer && s.status == SessionStatus.Open, "not open/buyer");
        if (block.timestamp < s.expiresAt) s.expiresAt = uint64(block.timestamp);
        emit SessionCloseRequested(id, s.expiresAt);
    }

    function voucherDigest(uint256 id, uint256 cumulativeAmount) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), keccak256(abi.encode(VOUCHER_TYPEHASH, id, cumulativeAmount))));
    }

    function claimSession(uint256 id, uint256 cumulativeAmount, bytes calldata sig) external nonReentrant {
        _claim(id, msg.sender, cumulativeAmount, sig);
    }

    function claimSessionWithSig(uint256 id, uint256 cumulativeAmount, bytes calldata voucherSig, bytes calldata providerSig) external nonReentrant {
        _claim(id, _recover(keccak256(abi.encode(CLAIM_TYPEHASH, id, cumulativeAmount)), providerSig), cumulativeAmount, voucherSig);
    }

    function _claim(uint256 id, address who, uint256 cumulativeAmount, bytes calldata sig) private {
        Session storage s = sessions[id];
        require(who == s.provider, "not provider");
        require(s.status == SessionStatus.Open, "not open");
        require(_open(uint256(s.expiresAt) + sessionClaimWindow[id]), "claim window over");
        require(_recoverDigest(voucherDigest(id, cumulativeAmount), sig) == s.buyer, "bad voucher");
        s.status = SessionStatus.Closed;
        uint256 gross = cumulativeAmount < s.hold ? cumulativeAmount : s.hold;
        uint256 tip = tipOf(gross, s.tipBps);
        uint256 net = gross - tip;
        uint256 back = s.hold - gross;
        reputation.record(s.provider, 0, net);
        _payTip(tip);
        _send(s.provider, net);
        _send(s.buyer, back);
        emit SessionClaimed(id, net, tip, back);
    }

    /// @notice Provider never claimed: anyone returns the whole hold to the buyer.
    function closeExpired(uint256 id) external nonReentrant {
        Session storage s = sessions[id];
        require(s.status == SessionStatus.Open && block.timestamp > uint256(s.expiresAt) + sessionClaimWindow[id], "not expired");
        _noHold(uint256(s.expiresAt) + sessionClaimWindow[id]);
        s.status = SessionStatus.Closed;
        _send(s.buyer, s.hold);
        emit SessionExpired(id, s.hold);
    }

    function _permit(address owner_, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) private {
        // try/catch: a front-run permit (same signature) must not block the job.
        try IERC20Permit(address(token)).permit(owner_, address(this), value, deadline, v, r, s) {} catch {}
    }
}
