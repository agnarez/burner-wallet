// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {AgmToken} from "../../src/agm/AgmToken.sol";
import {AgmSoulboundToken} from "../../src/agm/AgmSoulboundToken.sol";
import {AgmSoulboundNFT} from "../../src/agm/AgmSoulboundNFT.sol";
import {WrappedNative} from "../../src/agm/WrappedNative.sol";

contract AgmTokensTest is Test {
    address internal owner = makeAddr("owner");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    string internal constant LOGO =
        "https://raw.githubusercontent.com/agnarez/burner-wallet/main/assets/agna-logo.png";

    AgmToken internal agm;
    AgmSoulboundToken internal sagm;
    AgmSoulboundNFT internal nft;

    function setUp() public {
        agm = new AgmToken(owner, 404_000_000 ether, LOGO);
        sagm = new AgmSoulboundToken(owner);
        nft = new AgmSoulboundNFT(
            owner,
            "https://raw.githubusercontent.com/agnarez/burner-wallet/main/assets/agm/nft-metadata.json#"
        );
    }

    // --------------------------------------------------------------- AgmToken

    function test_agm_fixedSupplyMintedOnceToOwner() public view {
        assertEq(agm.name(), "Agna Muse");
        assertEq(agm.symbol(), "AGM");
        assertEq(agm.decimals(), 18);
        assertEq(agm.totalSupply(), 404_000_000 ether);
        assertEq(agm.balanceOf(owner), 404_000_000 ether);
        assertEq(agm.logoURI(), LOGO);
    }

    function test_agm_transferOk() public {
        vm.prank(owner);
        agm.transfer(alice, 100 ether);
        vm.prank(alice);
        agm.transfer(bob, 40 ether);
        assertEq(agm.balanceOf(alice), 60 ether);
        assertEq(agm.balanceOf(bob), 40 ether);
    }

    function test_agm_burnOwnReducesSupply() public {
        vm.prank(owner);
        agm.transfer(alice, 10 ether);
        vm.prank(alice);
        agm.burn(4 ether);
        assertEq(agm.balanceOf(alice), 6 ether);
        assertEq(agm.totalSupply(), 404_000_000 ether - 4 ether);
    }

    function test_agm_setLogoURI_ownerOnly() public {
        vm.prank(alice);
        vm.expectRevert();
        agm.setLogoURI("https://example.invalid/x.png");

        vm.prank(owner);
        agm.setLogoURI("https://example.invalid/y.png");
        assertEq(agm.logoURI(), "https://example.invalid/y.png");
    }

    // -------------------------------------------------------- AgmSoulboundToken

    function test_sagm_metadataAndDecimalsZero() public view {
        assertEq(sagm.name(), "Agna Muse Soulbound");
        assertEq(sagm.symbol(), "sAGM");
        assertEq(sagm.decimals(), 0);
    }

    function test_sagm_mintOwnerOnly() public {
        vm.prank(alice);
        vm.expectRevert();
        sagm.mint(alice, 1);

        vm.prank(owner);
        sagm.mint(alice, 3);
        assertEq(sagm.balanceOf(alice), 3);
        assertEq(sagm.totalSupply(), 3);
    }

    function test_sagm_transferAlwaysReverts() public {
        vm.prank(owner);
        sagm.mint(alice, 5);

        vm.prank(alice);
        vm.expectRevert(AgmSoulboundToken.Soulbound.selector);
        sagm.transfer(bob, 1);
        assertEq(sagm.balanceOf(alice), 5);
        assertEq(sagm.balanceOf(bob), 0);
    }

    function test_sagm_transferFromAndApproveAlwaysRevert() public {
        vm.prank(owner);
        sagm.mint(alice, 5);

        vm.prank(alice);
        vm.expectRevert(AgmSoulboundToken.Soulbound.selector);
        sagm.approve(bob, 1);

        vm.prank(bob);
        vm.expectRevert(AgmSoulboundToken.Soulbound.selector);
        sagm.transferFrom(alice, bob, 1);
    }

    function test_sagm_burnByHolderAndOwnerOnly() public {
        vm.prank(owner);
        sagm.mint(alice, 5);

        // Stranger cannot burn Alice's credential.
        vm.prank(bob);
        vm.expectRevert(AgmSoulboundToken.Soulbound.selector);
        sagm.burn(alice, 1);

        // Holder burns own.
        vm.prank(alice);
        sagm.burn(2);
        assertEq(sagm.balanceOf(alice), 3);

        // Owner revokes the rest.
        vm.prank(owner);
        sagm.burn(alice, 3);
        assertEq(sagm.balanceOf(alice), 0);
        assertEq(sagm.totalSupply(), 0);
    }

    // ---------------------------------------------------------- AgmSoulboundNFT

    function test_nft_mintAutoIdsAndTokenURI() public {
        vm.startPrank(owner);
        uint256 id1 = nft.mint(alice);
        uint256 id2 = nft.mint(bob);
        vm.stopPrank();

        assertEq(id1, 1);
        assertEq(id2, 2);
        assertEq(nft.ownerOf(1), alice);
        assertEq(nft.ownerOf(2), bob);
        assertEq(nft.name(), "Agna Muse");
        assertEq(nft.symbol(), "AGM");
        assertEq(
            nft.tokenURI(1),
            "https://raw.githubusercontent.com/agnarez/burner-wallet/main/assets/agm/nft-metadata.json#1"
        );
        assertEq(nft.nextTokenId(), 3);
    }

    function test_nft_mintOwnerOnly() public {
        vm.prank(alice);
        vm.expectRevert();
        nft.mint(alice);
    }

    function test_nft_transferAlwaysReverts() public {
        vm.prank(owner);
        nft.mint(alice);

        vm.prank(alice);
        vm.expectRevert(AgmSoulboundNFT.Soulbound.selector);
        nft.transferFrom(alice, bob, 1);

        vm.prank(alice);
        vm.expectRevert(AgmSoulboundNFT.Soulbound.selector);
        nft.safeTransferFrom(alice, bob, 1);

        vm.prank(alice);
        vm.expectRevert(AgmSoulboundNFT.Soulbound.selector);
        nft.safeTransferFrom(alice, bob, 1, "");

        assertEq(nft.ownerOf(1), alice);
    }

    function test_nft_approveAlwaysReverts() public {
        vm.prank(owner);
        nft.mint(alice);

        vm.prank(alice);
        vm.expectRevert(AgmSoulboundNFT.Soulbound.selector);
        nft.approve(bob, 1);

        vm.prank(alice);
        vm.expectRevert(AgmSoulboundNFT.Soulbound.selector);
        nft.setApprovalForAll(bob, true);
    }

    function test_nft_burnByHolderOrOwnerOnly() public {
        vm.startPrank(owner);
        nft.mint(alice); // 1
        nft.mint(alice); // 2
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(AgmSoulboundNFT.Soulbound.selector);
        nft.burn(1);

        vm.prank(alice);
        nft.burn(1);
        vm.expectRevert();
        nft.ownerOf(1);

        vm.prank(owner);
        nft.burn(2);
        assertEq(nft.balanceOf(alice), 0);
    }

    function test_nft_setBaseURI_ownerOnly() public {
        vm.prank(owner);
        nft.mint(alice);

        vm.prank(alice);
        vm.expectRevert();
        nft.setBaseURI("https://example.invalid/");

        vm.prank(owner);
        nft.setBaseURI("https://example.invalid/meta/");
        assertEq(nft.tokenURI(1), "https://example.invalid/meta/1");
    }

    // ------------------------------------------------------------ WrappedNative

    function test_wrapped_depositWithdrawOneToOne() public {
        WrappedNative w = new WrappedNative("Wrapped DOGE", "WDOGE");
        assertEq(w.name(), "Wrapped DOGE");
        assertEq(w.symbol(), "WDOGE");

        vm.deal(alice, 10 ether);
        vm.prank(alice);
        w.deposit{value: 3 ether}();
        assertEq(w.balanceOf(alice), 3 ether);
        assertEq(address(w).balance, 3 ether);
        assertEq(w.totalSupply(), 3 ether);

        uint256 before = alice.balance;
        vm.prank(alice);
        w.withdraw(1.25 ether);
        assertEq(w.balanceOf(alice), 1.75 ether);
        assertEq(alice.balance, before + 1.25 ether);
        assertEq(address(w).balance, w.totalSupply());
    }

    function test_wrapped_plainTransferWraps() public {
        WrappedNative w = new WrappedNative("Wrapped Ether", "WETH");
        vm.deal(alice, 2 ether);
        vm.prank(alice);
        (bool ok,) = address(w).call{value: 2 ether}("");
        assertTrue(ok);
        assertEq(w.balanceOf(alice), 2 ether);
    }

    function test_wrapped_cannotWithdrawMoreThanHeld() public {
        WrappedNative w = new WrappedNative("Wrapped DOGE", "WDOGE");
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        w.deposit{value: 1 ether}();
        vm.prank(alice);
        vm.expectRevert();
        w.withdraw(2 ether);
    }
}
