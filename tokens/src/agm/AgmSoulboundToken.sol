// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title AgmSoulboundToken (sAGM) — Agna Muse Soulbound
/// @notice Non-transferable ERC20-shaped credential. The owner mints units to
///         a recipient; after that the balance can never move to another
///         address — it can only be burned (by the holder, or revoked by
///         the owner).
/// @dev decimals() is 0 on purpose: sAGM counts whole credentials/points,
///      not a divisible currency, so 1 sAGM is the smallest unit.
///      transfer / transferFrom / approve ALWAYS revert, and {_update}
///      additionally rejects any non-mint, non-burn balance movement as
///      defence in depth.
contract AgmSoulboundToken is ERC20, Ownable {
    error Soulbound();

    /// @param initialOwner The only address allowed to mint (and revoke).
    constructor(address initialOwner) ERC20("Agna Muse Soulbound", "sAGM") Ownable(initialOwner) {}

    /// @notice Whole units only — see contract docs.
    function decimals() public pure override returns (uint8) {
        return 0;
    }

    /// @notice Mint `amount` sAGM to `to`. Owner only.
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }

    /// @notice Burn your own sAGM.
    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }

    /// @notice Burn `amount` sAGM from `account`. Callable by the holder
    ///         themselves or by the owner (credential revocation).
    /// @dev No allowance is involved: allowances cannot exist because
    ///      {approve} always reverts.
    function burn(address account, uint256 amount) external {
        if (msg.sender != account && msg.sender != owner()) revert Soulbound();
        _burn(account, amount);
    }

    /// @notice Always reverts: sAGM is soulbound.
    function transfer(address, uint256) public pure override returns (bool) {
        revert Soulbound();
    }

    /// @notice Always reverts: sAGM is soulbound.
    function transferFrom(address, address, uint256) public pure override returns (bool) {
        revert Soulbound();
    }

    /// @notice Always reverts: sAGM is soulbound, approvals are meaningless.
    function approve(address, uint256) public pure override returns (bool) {
        revert Soulbound();
    }

    /// @dev Only minting (from == 0) and burning (to == 0) may move balances.
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) revert Soulbound();
        super._update(from, to, value);
    }
}
