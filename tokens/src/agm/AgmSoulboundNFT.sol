// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title AgmSoulboundNFT (AGM) — Agna Muse soulbound NFT
/// @notice Transfer-locked ERC721 credential. The owner mints (tokenIds are
///         auto-assigned starting at 1); after minting, a token can never be
///         transferred — it can only be burned by its holder or the owner.
/// @dev tokenURI(tokenId) == baseURI ++ decimal(tokenId). For one shared
///      metadata file, set baseURI to e.g.
///      "https://raw.githubusercontent.com/agnarez/burner-wallet/main/assets/agm/nft-metadata.json#"
///      so every tokenURI resolves to that file (fragment = tokenId).
///      For per-token files, set baseURI to a directory ending in "/".
contract AgmSoulboundNFT is ERC721, Ownable {
    using Strings for uint256;

    error Soulbound();

    string private _baseURIValue;
    uint256 private _nextTokenId = 1;

    event BaseURIUpdated(string oldBaseURI, string newBaseURI);
    event Minted(address indexed to, uint256 indexed tokenId);

    /// @param initialOwner The only address allowed to mint / set baseURI.
    /// @param baseURI_ Initial base URI (see contract docs for the format).
    constructor(address initialOwner, string memory baseURI_)
        ERC721("Agna Muse", "AGM")
        Ownable(initialOwner)
    {
        _baseURIValue = baseURI_;
    }

    /// @notice Mint the next tokenId to `to`. Owner only.
    /// @dev Uses _safeMint: minting to a contract that cannot receive ERC721
    ///      reverts instead of trapping the credential there.
    function mint(address to) external onlyOwner returns (uint256 tokenId) {
        tokenId = _nextTokenId++;
        _safeMint(to, tokenId);
        emit Minted(to, tokenId);
    }

    /// @notice Burn `tokenId`. Callable by the holder or the contract owner.
    function burn(uint256 tokenId) external {
        address holder = ownerOf(tokenId); // reverts if token does not exist
        if (msg.sender != holder && msg.sender != owner()) revert Soulbound();
        _burn(tokenId);
    }

    /// @notice The tokenId the next mint will assign.
    function nextTokenId() external view returns (uint256) {
        return _nextTokenId;
    }

    function baseURI() external view returns (string memory) {
        return _baseURIValue;
    }

    /// @notice Update the base URI. Owner only.
    function setBaseURI(string calldata newBaseURI) external onlyOwner {
        emit BaseURIUpdated(_baseURIValue, newBaseURI);
        _baseURIValue = newBaseURI;
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        return string.concat(_baseURIValue, tokenId.toString());
    }

    /// @notice Always reverts: approvals are meaningless for a soulbound NFT.
    function approve(address, uint256) public pure override {
        revert Soulbound();
    }

    /// @notice Always reverts: approvals are meaningless for a soulbound NFT.
    function setApprovalForAll(address, bool) public pure override {
        revert Soulbound();
    }

    /// @dev The soulbound lock: any update that is neither a mint
    ///      (from == 0) nor a burn (to == 0) reverts. This covers
    ///      transferFrom and both safeTransferFrom variants.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        if (from != address(0) && to != address(0)) revert Soulbound();
        return super._update(to, tokenId, auth);
    }
}
