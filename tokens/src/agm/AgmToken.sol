// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title AgmToken (AGM) — Agna Muse
/// @notice Tradeable ERC20 with a fixed supply minted exactly once, in the
///         constructor, to the initial owner. There is no mint function, so
///         supply can only ever decrease (via {burn}).
/// @dev Deliberately minimal: no tax, no blacklist, no pause, no fees.
///      The soulbound credential lives in AgmSoulboundToken / AgmSoulboundNFT;
///      this token is freely transferable.
contract AgmToken is ERC20, Ownable {
    /// @notice Logo image URI (wallets/tokenlists may read this on-chain).
    string public logoURI;

    event LogoURIUpdated(string oldLogoURI, string newLogoURI);

    /// @param initialOwner Receives the entire fixed supply and ownership.
    /// @param totalSupply_ Fixed supply in wei units (18 decimals), minted once.
    /// @param logoURI_ Initial logo URI (may be empty, settable later).
    constructor(address initialOwner, uint256 totalSupply_, string memory logoURI_)
        ERC20("Agna Muse", "AGM")
        Ownable(initialOwner)
    {
        require(totalSupply_ > 0, "AGM: zero supply");
        logoURI = logoURI_;
        _mint(initialOwner, totalSupply_);
    }

    /// @notice Update the logo URI. Owner only.
    function setLogoURI(string calldata newLogoURI) external onlyOwner {
        emit LogoURIUpdated(logoURI, newLogoURI);
        logoURI = newLogoURI;
    }

    /// @notice Burn your own AGM, permanently reducing total supply.
    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}
