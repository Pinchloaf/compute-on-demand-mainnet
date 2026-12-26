// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev The parts of the core contracts (JobEscrow, ProviderRegistry, Reputation, VerdictAppeals) governance touches.
interface ICoreOwned {
    function owner() external view returns (address);
    function pendingOwner() external view returns (address);
    function acceptOwnership() external;
    function transferOwnership(address to) external;
}

interface IEscrowGov is ICoreOwned {
    function registry() external view returns (address);
    function tipRecipient() external view returns (address);
    function tipBps() external view returns (uint256);
    function arbiter() external view returns (address);
    function disputeWindow() external view returns (uint256);
    function verifyWindow() external view returns (uint256);
    function claimWindow() external view returns (uint256);
    function challengeCooldown() external view returns (uint256);
    function challengeBondBps() external view returns (uint256);
    function challengeBondMin() external view returns (uint256);
    function verifierShareBps() external view returns (uint256);
    function maxVerifierAttempts() external view returns (uint256);
    function repeatOffenderLosses() external view returns (uint256);
    function appealWindow() external view returns (uint256);
    function minDisputeVerifiers() external view returns (uint256);
    function providerDisputeStake() external view returns (uint256);
    function minDisputableAmount() external view returns (uint256);
    function maxJobAmount() external view returns (uint256);
    function maxSessionHold() external view returns (uint256);
    function maxEscrowBalance() external view returns (uint256);
    function sequencerFeed() external view returns (address);
    function setTip(address recipient, uint16 bps) external;
    function setWindows(uint64 d, uint64 v, uint64 c, uint64 cd) external;
    function setChallengeParams(uint16 bondBps, uint128 bondMin, uint16 share, uint8 attempts, uint8 repeatLosses) external;
    function setLimits(uint256 maxJob, uint256 maxHold, uint256 maxBalance) external;
    function setProviderDisputeStake(uint256 s) external;
    function setMinDisputableAmount(uint256 a) external;
    function setDisputeParams(uint64 appealWindow, uint8 minVerifiers) external;
    function setSequencerFeed(address f) external;
    function setArbiter(address a) external;
    function setPaused(bool p) external;

    function setPauser(address p) external;
}

interface IRegistryGov is ICoreOwned {
    function minStake() external view returns (uint256);
    function unbondingPeriod() external view returns (uint256);
    function slasher() external view returns (address);
    function verifierStake() external view returns (uint256);
    function verifierMinAge() external view returns (uint256);
    function maxStakePerWallet() external view returns (uint256);
    function verifierSince(address w) external view returns (uint64);
    function stakeOf(address w) external view returns (uint256);
    function setParams(uint256 minStake, uint256 unbonding, address slasher) external;
    function setAppeals(address a) external;
    function setVerifierParams(uint256 stake, uint256 minAge) external;
    function setMaxStake(uint256 m) external;
    function setSnapshot(address s) external;
    function setPaused(bool p) external;

    function setPauser(address p) external;
}

interface IReputationGov is ICoreOwned {
    function setWriter(address w) external;
}

interface IAppealsGov {
    function escrow() external view returns (address);
    function endLaunchGuard() external;
    function launchGuard() external view returns (bool);
}

interface ISnapshotGov {
    function addRegistry(address r) external;

    function removeRegistry(address r) external;
    function activate(address r) external;
    function stakeAt(address w, uint256 t) external view returns (uint256);
    function stakeOf(address w) external view returns (uint256);
    function totalAt(uint256 t) external view returns (uint256);
    function minStakeOver(address w, uint256 from, uint256 to) external view returns (uint256);
    function registries(uint256 i) external view returns (address);
    function registryCount() external view returns (uint256);
}

interface IReleaseGov {
    function isUsable(address a) external view returns (bool);
    function entryOf(address a) external view returns (uint256);
    function wiringHash(uint256 idx) external view returns (bytes32);
    function revokeByFlag(bytes32 proposalId) external;
    function releaseOf(address a) external view returns (bytes32 proposalId, uint8 status, uint64 endorsedAt);
}

interface IGovernorTimes {
    function times(uint256 i) external view returns (uint256);
    function flagSettled(bytes32 target) external view returns (bool);
    function execTier() external view returns (uint8);
}

/// @dev Proposal classes and timelock tiers shared by Governor and ParamRegistry.
library GovTypes {
    uint8 internal constant S = 1; // settings
    uint8 internal constant R = 2; // release
    uint8 internal constant G = 3; // meta
    uint8 internal constant F = 4; // malicious-code flag
    // Governor.times indices (all governable inside hard bounds; lowering a governance delay is class G)
    uint8 internal constant PROPOSER_AGE = 0;
    uint8 internal constant STAKE_AGE = 1;
    uint8 internal constant REVIEW_S = 2; // +1 R, +2 G
    uint8 internal constant VOTE_S = 5; // +1 R, +2 G, +3 F
    uint8 internal constant TL_T0 = 9; // +1 T1, +2 T2, +3 T3
    uint8 internal constant FLAG_WINDOW = 13;
    uint8 internal constant GRACE = 14;
    uint8 internal constant COOLDOWN = 15;
    uint8 internal constant SWING = 16;
    uint8 internal constant RAISE_INTERVAL = 17;
    uint8 internal constant NTIMES = 18;
}
