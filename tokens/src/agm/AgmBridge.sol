// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title AgmBridge (bAGM) — lock/mint bridge for AGM, testnet edition
/// @notice One bridge is deployed per chain. The bridge contract itself is
///         the bridged ERC20 ("Bridged Agna Muse", bAGM) on that chain.
///
///         Outbound (this chain -> other chain):
///           1. lock(agmToken, amount, destChainId, recipient)
///              AGM moves into this contract; a {Locked} event with a
///              monotonically increasing nonce is emitted.
///           2. The relayer observes {Locked} and calls mintWrapped(...) on
///              the destination chain's bridge, minting bAGM to recipient.
///
///         Return (other chain -> this chain):
///           1. burnToUnlock(amount, destChainId, recipient) on the chain
///              holding bAGM burns it and emits {Burned} with its own nonce.
///           2. The relayer observes {Burned} and calls unlock(...) here,
///              releasing the originally locked AGM to recipient.
///
/// @dev TRUST MODEL — READ BEFORE ANY NON-TESTNET USE: this is a trusted-
///      relayer bridge. The relayer (initially the owner) can call
///      mintWrapped/unlock for any (srcChainId, nonce) exactly once each;
///      nothing on-chain verifies that a matching lock/burn really happened
///      on the source chain. A compromised or malicious relayer key can
///      mint unbacked bAGM and drain locked AGM. That is acceptable for
///      Sepolia <-> Base Sepolia testing and NOTHING else.
///
///      Replay protection: processedMints / processedUnlocks are keyed by
///      (srcChainId, nonce); each pair can be consumed at most once.
///      Lock nonces and burn nonces are separate counters, and mint/unlock
///      replay sets are separate, so a lock nonce and a burn nonce from the
///      same source chain never collide.
///
///      Pausing halts lock/mintWrapped/burnToUnlock/unlock. Ordinary bAGM
///      transfers keep working while paused.
contract AgmBridge is ERC20, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice The native AGM token locked/unlocked by this bridge.
    ///         May be address(0) at deploy time (destination-only start) and
    ///         set exactly once afterwards via {setAgmToken}.
    IERC20 public agmToken;

    /// @notice The trusted relayer allowed to mintWrapped/unlock.
    ///         Starts as the initial owner; rotatable by the owner.
    address public relayer;

    /// @notice Logo image URI for bAGM (wallets/tokenlists may read it).
    string public logoURI;

    /// @notice Total AGM currently locked in this bridge (accounting view;
    ///         direct donations to the contract do not increase it).
    uint256 public totalLocked;

    /// @notice Next outbound lock nonce.
    uint256 public lockNonce;
    /// @notice Next outbound burn nonce.
    uint256 public burnNonce;

    mapping(uint256 srcChainId => mapping(uint256 nonce => bool)) public processedMints;
    mapping(uint256 srcChainId => mapping(uint256 nonce => bool)) public processedUnlocks;

    event Locked(
        address indexed sender,
        address indexed token,
        uint256 indexed destChainId,
        address recipient,
        uint256 amount,
        uint256 nonce
    );
    event MintedWrapped(
        uint256 indexed srcChainId, uint256 indexed nonce, address indexed recipient, uint256 amount
    );
    event Burned(
        address indexed sender, uint256 indexed destChainId, address indexed recipient, uint256 amount, uint256 nonce
    );
    event Unlocked(
        uint256 indexed srcChainId, uint256 indexed nonce, address indexed recipient, uint256 amount
    );
    event AgmTokenSet(address indexed agmToken);
    event RelayerUpdated(address indexed oldRelayer, address indexed newRelayer);
    event LogoURIUpdated(string oldLogoURI, string newLogoURI);

    error NotRelayer();
    error ZeroAmount();
    error ZeroRecipient();
    error BadDestChain();
    error WrongToken();
    error AgmTokenNotSet();
    error AgmTokenAlreadySet();
    error AlreadyProcessed();
    error InsufficientLocked();

    modifier onlyRelayer() {
        if (msg.sender != relayer) revert NotRelayer();
        _;
    }

    /// @param initialOwner Owner and initial relayer (the burner wallet).
    /// @param agmToken_ This chain's AGM token, or address(0) to set later.
    /// @param logoURI_ Initial bAGM logo URI (may be empty).
    constructor(address initialOwner, address agmToken_, string memory logoURI_)
        ERC20("Bridged Agna Muse", "bAGM")
        Ownable(initialOwner)
    {
        relayer = initialOwner;
        logoURI = logoURI_;
        if (agmToken_ != address(0)) {
            agmToken = IERC20(agmToken_);
            emit AgmTokenSet(agmToken_);
        }
    }

    // ------------------------------------------------------------------ admin

    /// @notice Set the AGM token exactly once (only if deployed with zero).
    /// @dev One-time by design: swapping the locked token after deposits
    ///      exist would corrupt the lock accounting.
    function setAgmToken(address agmToken_) external onlyOwner {
        if (address(agmToken) != address(0)) revert AgmTokenAlreadySet();
        require(agmToken_ != address(0), "bAGM: zero token");
        agmToken = IERC20(agmToken_);
        emit AgmTokenSet(agmToken_);
    }

    /// @notice Rotate the relayer key. Owner only.
    function setRelayer(address newRelayer) external onlyOwner {
        require(newRelayer != address(0), "bAGM: zero relayer");
        emit RelayerUpdated(relayer, newRelayer);
        relayer = newRelayer;
    }

    function setLogoURI(string calldata newLogoURI) external onlyOwner {
        emit LogoURIUpdated(logoURI, newLogoURI);
        logoURI = newLogoURI;
    }

    /// @notice Halt all bridge operations (bAGM transfers unaffected).
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // --------------------------------------------------------------- outbound

    /// @notice Lock AGM here to be minted as bAGM on `destChainId`.
    /// @param token Must be this bridge's AGM token (checked, so a wrong
    ///        token can never be silently locked).
    /// @param amount AGM amount to lock (caller must approve this contract).
    /// @param destChainId Destination chain id (e.g. 84532 Base Sepolia).
    /// @param recipient Address that receives bAGM on the destination chain.
    /// @return nonce The lock nonce the relayer must quote in mintWrapped.
    function lock(address token, uint256 amount, uint256 destChainId, address recipient)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 nonce)
    {
        if (address(agmToken) == address(0)) revert AgmTokenNotSet();
        if (token != address(agmToken)) revert WrongToken();
        if (amount == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroRecipient();
        if (destChainId == 0 || destChainId == block.chainid) revert BadDestChain();

        // Measure what actually arrived (robust even if AGM ever gained a
        // transfer fee; today's AGM has none, so received == amount).
        uint256 before = agmToken.balanceOf(address(this));
        agmToken.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = agmToken.balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();

        totalLocked += received;
        nonce = lockNonce++;
        emit Locked(msg.sender, token, destChainId, recipient, received, nonce);
    }

    /// @notice Burn your bAGM here to unlock AGM on `destChainId`.
    /// @return nonce The burn nonce the relayer must quote in unlock.
    function burnToUnlock(uint256 amount, uint256 destChainId, address recipient)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 nonce)
    {
        if (amount == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroRecipient();
        if (destChainId == 0 || destChainId == block.chainid) revert BadDestChain();

        _burn(msg.sender, amount);
        nonce = burnNonce++;
        emit Burned(msg.sender, destChainId, recipient, amount, nonce);
    }

    // ---------------------------------------------------------------- inbound

    /// @notice Relayer: mint bAGM against a {Locked} event from `srcChainId`.
    /// @dev Each (srcChainId, nonce) pair mints at most once, ever.
    function mintWrapped(uint256 srcChainId, uint256 nonce, address recipient, uint256 amount)
        external
        onlyRelayer
        nonReentrant
        whenNotPaused
    {
        if (amount == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroRecipient();
        if (processedMints[srcChainId][nonce]) revert AlreadyProcessed();
        processedMints[srcChainId][nonce] = true;

        _mint(recipient, amount);
        emit MintedWrapped(srcChainId, nonce, recipient, amount);
    }

    /// @notice Relayer: release locked AGM against a {Burned} event from
    ///         `srcChainId`.
    /// @dev Each (srcChainId, nonce) pair unlocks at most once, ever, and
    ///      never more than {totalLocked}.
    function unlock(uint256 srcChainId, uint256 nonce, address recipient, uint256 amount)
        external
        onlyRelayer
        nonReentrant
        whenNotPaused
    {
        if (address(agmToken) == address(0)) revert AgmTokenNotSet();
        if (amount == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroRecipient();
        if (processedUnlocks[srcChainId][nonce]) revert AlreadyProcessed();
        if (amount > totalLocked) revert InsufficientLocked();
        processedUnlocks[srcChainId][nonce] = true;
        totalLocked -= amount;

        agmToken.safeTransfer(recipient, amount);
        emit Unlocked(srcChainId, nonce, recipient, amount);
    }

    // ------------------------------------------------------------------ views

    function isMintProcessed(uint256 srcChainId, uint256 nonce) external view returns (bool) {
        return processedMints[srcChainId][nonce];
    }

    function isUnlockProcessed(uint256 srcChainId, uint256 nonce) external view returns (bool) {
        return processedUnlocks[srcChainId][nonce];
    }
}
