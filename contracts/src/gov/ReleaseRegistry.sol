// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title ReleaseRegistry - versions endorsed by a class R vote (lane G, design 2.4). No proxies.
/// @notice kind 1 = contract set: the keccak256 of each contract's exact initcode (constructor args included). Anyone
/// may deploy an endorsed initcode with CREATE2 through deployEndorsed after activatesAt; nothing else can make an
/// address usable (there is no "register address" function, GT-3 / RT-03a). kind 2 = node release: artifact and
/// manifest sha256, version and minimum version (anti-rollback). Nothing here moves funds or re-points contracts.
contract ReleaseRegistry {
    uint8 public constant ENDORSED = 1;
    uint8 public constant REVOKED = 2;
    uint8 public constant FLAGGED = 3; // A3-01: revoked by a passed class F flag against this entry's proposal
    uint256 public constant HALT_MAX = 72 hours;
    uint256 public constant HALT_COOLDOWN = 7 days; // RT1-09: no back-to-back halts without a vote

    struct Entry {
        uint8 kind;
        uint8 status;
        uint64 endorsedAt;
        uint64 activatesAt;
        uint32 version;
        uint32 minVersion;
        bytes32 proposalId; // the governance proposal that endorsed it (flags revoke by proposal)
        bytes32 infoHash; // commit, build recipe, selector list, storage layout, migration notes, caps (off-chain doc)
        bytes32 artifactHash; // kind 2: sha256 of the release manifest
        bytes32 wiringHash; // kind 1: keccak256(abi.encode(addresses[4], wiring[4])) for ParamRegistry.addSet
        bytes32[] initHashes; // kind 1
    }

    address public admin;
    address public timelock;
    address public governor;
    address public params; // ParamRegistry: its sentinel may halt adoption for 72 h
    address public signerKey; // minisign/first-install signer id hint (rotation = class R)
    uint256 public haltedUntil;
    Entry[] internal _e;
    mapping(address => uint256) internal _deployedBy; // address => entry index + 1
    mapping(address => bytes32) public deployedCodehash;
    mapping(bytes32 => uint256[]) internal _byProposal; // proposal id => entry indices

    event Endorsed(uint256 indexed idx, uint8 kind, bytes32 proposalId, uint64 activatesAt, uint32 version);
    event Revoked(uint256 indexed idx);
    event Deployed(uint256 indexed idx, address addr, bytes32 initHash, bytes32 codehash);
    event Halted(uint256 until);

    constructor() {
        admin = msg.sender;
    }

    function bootstrap(address timelock_, address governor_, address params_) external {
        require(msg.sender == admin && timelock_ != address(0), "bootstrap");
        timelock = timelock_;
        governor = governor_;
        params = params_;
        admin = address(0);
    }

    modifier onlyTimelock() {
        require(msg.sender == timelock, "not timelock");
        _;
    }

    /// @notice Executed by the Timelock after a class R vote. The proposal id is filled in by the Governor's
    /// execution context (Governor.executing()).
    function endorse(uint8 kind, uint64 activationDelay, uint32 version, uint32 minVersion, bytes32 infoHash, bytes32 artifactHash, bytes32 wiring, bytes32[] calldata initHashes)
        external
        onlyTimelock
    {
        require(kind == 1 ? initHashes.length > 0 && initHashes.length <= 8 : kind == 2 && artifactHash != 0, "entry");
        if (kind == 2) {
            uint256 lv = latestNodeVersion();
            require(version > lv && minVersion <= version, "version");
        }
        bytes32 pid = IExecuting(governor).executing();
        _e.push(Entry(kind, ENDORSED, uint64(block.timestamp), uint64(block.timestamp + activationDelay), version, minVersion, pid, infoHash, artifactHash, wiring, initHashes));
        if (pid != 0) _byProposal[pid].push(_e.length - 1);
        emit Endorsed(_e.length - 1, kind, pid, uint64(block.timestamp + activationDelay), version);
    }

    function revoke(uint256 idx) external onlyTimelock {
        _revoke(idx);
    }

    /// @notice A class F flag that passed revokes whatever its target proposal endorsed.
    function revokeByFlag(bytes32 proposalId) external {
        require(msg.sender == governor, "not governor");
        uint256[] storage l = _byProposal[proposalId];
        for (uint256 i; i < l.length; ++i) if (_e[l[i]].status == ENDORSED) _revoke(l[i], FLAGGED);
    }

    function _revoke(uint256 idx) private {
        _revoke(idx, REVOKED);
    }

    function _revoke(uint256 idx, uint8 st) private {
        require(_e[idx].status == ENDORSED, "not endorsed");
        _e[idx].status = st;
        emit Revoked(idx);
    }

    /// @notice A3-01/A3-03: the endorsing proposal and status (1 endorsed, 2 revoked, 3 flagged) of a deployed address.
    function releaseOf(address a) external view returns (bytes32 proposalId, uint8 status, uint64 endorsedAt) {
        uint256 i = _deployedBy[a];
        require(i != 0, "not deployed here");
        Entry storage e = _e[i - 1];
        return (e.proposalId, e.status, e.endorsedAt);
    }

    /// @notice Status of an entry (0 = no such entry, 1 = endorsed, 2 = revoked, 3 = flagged); the Governor checks it at propose time.
    function statusOf(uint256 idx) external view returns (uint8) {
        return idx < _e.length ? _e[idx].status : 0;
    }

    function setSignerKey(address k) external onlyTimelock {
        signerKey = k;
    }

    /// @notice Sentinel stop of node-release adoption for 72 h. RT1-09: a new halt only HALT_COOLDOWN after the last one ended.
    function halt() external {
        require(msg.sender == ISentinel(params).sentinel(), "not sentinel");
        require(haltedUntil == 0 || block.timestamp >= haltedUntil + HALT_COOLDOWN, "halt cooldown");
        haltedUntil = block.timestamp + HALT_MAX;
        emit Halted(haltedUntil);
    }

    /// @notice CREATE2-deploy an endorsed initcode. The address is a function of the endorsed bytes and the salt.
    function deployEndorsed(uint256 idx, bytes calldata initcode, bytes32 salt) external returns (address a) {
        Entry storage e = _e[idx];
        require(e.kind == 1 && e.status == ENDORSED, "not endorsed");
        require(block.timestamp >= e.activatesAt, "not active");
        bytes32 h = keccak256(initcode);
        require(_initOk(e, h), "initcode not endorsed");
        bytes memory code = initcode;
        assembly ("memory-safe") {
            a := create2(0, add(code, 32), mload(code), salt)
        }
        require(a != address(0), "create2");
        _deployedBy[a] = idx + 1;
        deployedCodehash[a] = a.codehash;
        emit Deployed(idx, a, h, a.codehash);
    }

    /// @dev RT-03a/b: only the exact endorsed initcode (constructor args included) can be deployed.
    function _initOk(Entry storage e, bytes32 h) internal view virtual returns (bool ok) {
        for (uint256 i; i < e.initHashes.length; ++i) if (e.initHashes[i] == h) ok = true;
    }

    function predict(bytes32 initHash, bytes32 salt) external view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initHash)))));
    }

    /// @notice Built by deployEndorsed from a still-endorsed entry and its code unchanged since.
    function isUsable(address a) public view virtual returns (bool) {
        uint256 i = _deployedBy[a];
        return i != 0 && _e[i - 1].status == ENDORSED && a.codehash == deployedCodehash[a] && a.codehash != 0;
    }

    function entryOf(address a) external view returns (uint256) {
        require(_deployedBy[a] != 0, "not deployed here");
        return _deployedBy[a] - 1;
    }

    function wiringHash(uint256 idx) external view returns (bytes32) {
        return _e[idx].wiringHash;
    }

    function count() external view returns (uint256) {
        return _e.length;
    }

    function entry(uint256 idx) external view returns (Entry memory) {
        return _e[idx];
    }

    function latestNodeVersion() public view returns (uint32 v) {
        for (uint256 i = _e.length; i > 0; --i) if (_e[i - 1].kind == 2 && _e[i - 1].status == ENDORSED) return _e[i - 1].version;
    }

    /// @notice What a node may adopt now: the newest endorsed, active, unhalted node release (0 = none).
    function adoptable() external view returns (uint256 idx1, uint32 version, uint32 minVersion, bytes32 artifactHash) {
        if (block.timestamp < haltedUntil) return (0, 0, 0, 0);
        for (uint256 i = _e.length; i > 0; --i) {
            Entry storage e = _e[i - 1];
            if (e.kind == 2 && e.status == ENDORSED && block.timestamp >= e.activatesAt) return (i, e.version, e.minVersion, e.artifactHash);
        }
    }
}

interface IExecuting {
    function executing() external view returns (bytes32);
}

interface ISentinel {
    function sentinel() external view returns (address);
}
