// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IEscrowJobs {
    function jobs(uint256 id)
        external
        view
        returns (address buyer, address provider, uint128 amount, uint64 deadline, uint64 committedAt, uint16 tipBps, uint8 capBit, uint8 status, bytes32 specHash, bytes32 resultHash);
}

interface IRegistryView {
    function isActive(address wallet) external view returns (bool);
    function stakeOf(address wallet) external view returns (uint256);
}

/// @title QualityRatings - buyer quality ratings (1-5 stars), separate from Reputation.
/// @notice Stand-alone: reads JobEscrow.jobs() and ProviderRegistry, so Registry / Reputation / Escrow
///  stay as deployed. No owner, no admin: nobody can edit, delete or forge a rating.
///  Rules enforced here (the client adds a Bayesian prior and the ranking on top):
///   - only the buyer of a job in status Paid can rate it, once, within rateWindow of the commit
///   - jobs below minRatedAmount cannot be rated (dust jobs bought only to rate)
///   - weight = amount paid, capped per job (maxWeightPerJob) ...
///   - ... scaled by the buyer's diversity: (1 + d) / (1 + FULL_AFTER), d = distinct OTHER providers
///     with stake >= diversityMinStake this buyer had rated before. A fresh sybil wallet that only
///     ever buys from one provider counts 1/3; full weight needs real paid jobs at 2 other providers.
///   - capped per (provider, buyer) at maxWeightPerBuyer in total
///   - a rater that is itself an active registered provider counts 0 (competitor down-rating);
///     its rating is still recorded and emitted.
contract QualityRatings {
    uint8 internal constant STATUS_PAID = 4; // JobEscrow.JobStatus.Paid
    uint8 public constant FULL_AFTER = 2;

    IEscrowJobs public immutable escrow;
    IRegistryView public immutable registry;
    uint128 public immutable minRatedAmount;
    uint128 public immutable maxWeightPerJob;
    uint128 public immutable maxWeightPerBuyer;
    uint256 public immutable diversityMinStake;
    uint64 public immutable rateWindow;

    struct Agg {
        uint128 weight; // sum of counted weights (token units)
        uint128 weightedStars; // sum of weight * stars
        uint32 ratings; // ratings with weight > 0
        uint32 raters; // distinct buyers with weight > 0
        uint32 ignored; // ratings recorded with weight 0
    }

    mapping(address => Agg) public aggs; // provider => aggregate
    mapping(uint256 => uint8) public ratingOf; // jobId => stars (0 = not rated)
    mapping(address => mapping(address => uint128)) public counted; // provider => buyer => counted weight
    mapping(address => mapping(address => bool)) public ratedBefore; // buyer => provider
    mapping(address => uint32) public diverseProviders; // buyer => distinct providers rated (stake >= diversityMinStake)
    mapping(address => mapping(address => bool)) private _diverse; // buyer => provider counted in diverseProviders

    bytes32 public constant RATE_TYPEHASH = keccak256("Rate(uint256 jobId,uint8 stars,bytes32 noteHash)");
    bytes32 private immutable _CACHED_DOMAIN;
    uint256 private immutable _CACHED_CHAIN;

    event Rated(uint256 indexed jobId, address indexed provider, address indexed buyer, uint8 stars, uint256 amount, uint256 weight, bytes32 noteHash);

    constructor(IEscrowJobs escrow_, IRegistryView registry_, uint128 minRatedAmount_, uint128 maxWeightPerJob_, uint128 maxWeightPerBuyer_, uint256 diversityMinStake_, uint64 rateWindow_) {
        require(minRatedAmount_ > 0 && maxWeightPerJob_ >= minRatedAmount_ && maxWeightPerBuyer_ >= maxWeightPerJob_, "params");
        require(rateWindow_ >= 1 hours && rateWindow_ <= 90 days, "window");
        escrow = escrow_;
        registry = registry_;
        minRatedAmount = minRatedAmount_;
        maxWeightPerJob = maxWeightPerJob_;
        maxWeightPerBuyer = maxWeightPerBuyer_;
        diversityMinStake = diversityMinStake_;
        rateWindow = rateWindow_;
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
                keccak256("CodQualityRatings"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    function rate(uint256 jobId, uint8 stars, bytes32 noteHash) external returns (uint256) {
        return _rate(msg.sender, jobId, stars, noteHash);
    }

    /// @notice Gasless: anyone (a relayer) submits the buyer's signed Rate. Single-use (one rating per job).
    function rateWithSig(uint256 jobId, uint8 stars, bytes32 noteHash, bytes calldata sig) external returns (uint256) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), keccak256(abi.encode(RATE_TYPEHASH, jobId, stars, noteHash))));
        return _rate(_recover(digest, sig), jobId, stars, noteHash);
    }

    function _rate(address who, uint256 jobId, uint8 stars, bytes32 noteHash) private returns (uint256 w) {
        require(stars >= 1 && stars <= 5, "stars 1-5");
        (address buyer, address provider, uint128 amount,, uint64 committedAt,,, uint8 status,,) = escrow.jobs(jobId);
        require(who == buyer && buyer != address(0), "not buyer");
        require(status == STATUS_PAID, "job not paid");
        require(ratingOf[jobId] == 0, "already rated");
        require(block.timestamp <= uint256(committedAt) + rateWindow, "rating window closed");
        require(amount >= minRatedAmount, "job too small to rate");
        ratingOf[jobId] = stars;

        if (!registry.isActive(who)) {
            w = amount > maxWeightPerJob ? maxWeightPerJob : amount;
            uint256 d = diverseProviders[who] - (_diverse[who][provider] ? 1 : 0);
            if (d > FULL_AFTER) d = FULL_AFTER;
            w = (w * (1 + d)) / (1 + FULL_AFTER);
            uint128 used = counted[provider][who];
            uint256 room = used >= maxWeightPerBuyer ? 0 : maxWeightPerBuyer - used;
            if (w > room) w = room;
        }
        Agg storage a = aggs[provider];
        if (w > 0) {
            if (counted[provider][who] == 0) a.raters += 1;
            counted[provider][who] += uint128(w);
            a.weight += uint128(w);
            a.weightedStars += uint128(w * stars);
            a.ratings += 1;
        } else {
            a.ignored += 1;
        }
        if (!ratedBefore[who][provider]) ratedBefore[who][provider] = true;
        if (!_diverse[who][provider] && registry.stakeOf(provider) >= diversityMinStake) {
            _diverse[who][provider] = true;
            diverseProviders[who] += 1;
        }
        emit Rated(jobId, provider, who, stars, amount, w, noteHash);
    }

    /// @notice Raw aggregate; average stars = weightedStars / weight (client adds a prior).
    function score(address provider) external view returns (uint256 weight, uint256 weightedStars, uint256 ratings, uint256 raters, uint256 ignored) {
        Agg memory a = aggs[provider];
        return (a.weight, a.weightedStars, a.ratings, a.raters, a.ignored);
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
