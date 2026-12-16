// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {AgmToken} from "../../src/agm/AgmToken.sol";
import {AgmBridge} from "../../src/agm/AgmBridge.sol";

/// @notice Simulates the Sepolia <-> Base Sepolia pair in one EVM:
///         `src` bridge locks AGM, `dst` bridge mints bAGM; then bAGM is
///         burned on `dst` and AGM unlocked on `src`. Chain ids are just
///         numbers quoted to the relayer functions, as on real deployments.
contract AgmBridgeTest is Test {
    uint256 internal constant SEPOLIA = 11155111;
    uint256 internal constant BASE_SEPOLIA = 84532;

    address internal owner = makeAddr("owner"); // burner: owner + relayer
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    string internal constant LOGO =
        "https://raw.githubusercontent.com/agnarez/burner-wallet/main/assets/agna-logo.png";

    AgmToken internal agm; // AGM on "Sepolia"
    AgmBridge internal src; // bridge on "Sepolia"
    AgmBridge internal dst; // bridge on "Base Sepolia" (bAGM lives here)

    function setUp() public {
        agm = new AgmToken(owner, 1_000_000 ether, LOGO);
        src = new AgmBridge(owner, address(agm), LOGO);
        dst = new AgmBridge(owner, address(0), LOGO); // destination-only start

        vm.prank(owner);
        agm.transfer(alice, 1_000 ether);
    }

    function _lock(uint256 amount) internal returns (uint256 nonce) {
        vm.startPrank(alice);
        agm.approve(address(src), amount);
        nonce = src.lock(address(agm), amount, BASE_SEPOLIA, alice);
        vm.stopPrank();
    }

    function test_bridge_metadata() public view {
        assertEq(dst.name(), "Bridged Agna Muse");
        assertEq(dst.symbol(), "bAGM");
        assertEq(dst.relayer(), owner);
        assertEq(address(src.agmToken()), address(agm));
    }

    function test_lockThenMintWrapped() public {
        uint256 nonce = _lock(100 ether);
        assertEq(nonce, 0);
        assertEq(agm.balanceOf(address(src)), 100 ether);
        assertEq(src.totalLocked(), 100 ether);
        assertEq(agm.balanceOf(alice), 900 ether);

        vm.prank(owner); // relayer
        dst.mintWrapped(SEPOLIA, nonce, alice, 100 ether);
        assertEq(dst.balanceOf(alice), 100 ether);
        assertTrue(dst.isMintProcessed(SEPOLIA, nonce));
    }

    function test_mintWrapped_replayReverts() public {
        uint256 nonce = _lock(50 ether);
        vm.startPrank(owner);
        dst.mintWrapped(SEPOLIA, nonce, alice, 50 ether);
        vm.expectRevert(AgmBridge.AlreadyProcessed.selector);
        dst.mintWrapped(SEPOLIA, nonce, alice, 50 ether);
        vm.stopPrank();
        assertEq(dst.balanceOf(alice), 50 ether);
    }

    function test_mintWrapped_onlyRelayer() public {
        vm.prank(alice);
        vm.expectRevert(AgmBridge.NotRelayer.selector);
        dst.mintWrapped(SEPOLIA, 0, alice, 1 ether);
    }

    function test_burnThenUnlock_roundTrip() public {
        uint256 lockNonce = _lock(100 ether);
        vm.prank(owner);
        dst.mintWrapped(SEPOLIA, lockNonce, alice, 100 ether);

        // Alice sends bAGM back: burn on dst, unlock on src to bob.
        vm.prank(alice);
        uint256 burnNonce = dst.burnToUnlock(40 ether, SEPOLIA, bob);
        assertEq(burnNonce, 0);
        assertEq(dst.balanceOf(alice), 60 ether);

        vm.prank(owner);
        src.unlock(BASE_SEPOLIA, burnNonce, bob, 40 ether);
        assertEq(agm.balanceOf(bob), 40 ether);
        assertEq(src.totalLocked(), 60 ether);
        assertTrue(src.isUnlockProcessed(BASE_SEPOLIA, burnNonce));
    }

    function test_unlock_replayReverts() public {
        _lock(10 ether);
        vm.startPrank(owner);
        src.unlock(BASE_SEPOLIA, 7, alice, 10 ether);
        vm.expectRevert(AgmBridge.AlreadyProcessed.selector);
        src.unlock(BASE_SEPOLIA, 7, alice, 10 ether);
        vm.stopPrank();
    }

    function test_unlock_cannotExceedLocked() public {
        _lock(10 ether);
        vm.prank(owner);
        vm.expectRevert(AgmBridge.InsufficientLocked.selector);
        src.unlock(BASE_SEPOLIA, 0, alice, 11 ether);
    }

    function test_unlock_onlyRelayer() public {
        _lock(10 ether);
        vm.prank(alice);
        vm.expectRevert(AgmBridge.NotRelayer.selector);
        src.unlock(BASE_SEPOLIA, 0, alice, 10 ether);
    }

    function test_lock_wrongTokenReverts() public {
        vm.startPrank(alice);
        vm.expectRevert(AgmBridge.WrongToken.selector);
        src.lock(address(dst), 1 ether, BASE_SEPOLIA, alice);
        vm.stopPrank();
    }

    function test_lock_sameChainReverts() public {
        vm.startPrank(alice);
        agm.approve(address(src), 1 ether);
        vm.expectRevert(AgmBridge.BadDestChain.selector);
        src.lock(address(agm), 1 ether, block.chainid, alice);
        vm.stopPrank();
    }

    function test_lock_zeroAmountAndRecipientRevert() public {
        vm.startPrank(alice);
        vm.expectRevert(AgmBridge.ZeroAmount.selector);
        src.lock(address(agm), 0, BASE_SEPOLIA, alice);
        vm.expectRevert(AgmBridge.ZeroRecipient.selector);
        src.lock(address(agm), 1 ether, BASE_SEPOLIA, address(0));
        vm.stopPrank();
    }

    function test_noncesIncreaseIndependently() public {
        assertEq(_lock(1 ether), 0);
        assertEq(_lock(1 ether), 1);

        vm.prank(owner);
        dst.mintWrapped(SEPOLIA, 0, alice, 2 ether);
        vm.startPrank(alice);
        assertEq(dst.burnToUnlock(1 ether, SEPOLIA, alice), 0);
        assertEq(dst.burnToUnlock(1 ether, SEPOLIA, alice), 1);
        vm.stopPrank();
    }

    function test_pauseHaltsBridgeOpsButNotBagmTransfers() public {
        uint256 nonce = _lock(10 ether);
        vm.prank(owner);
        dst.mintWrapped(SEPOLIA, nonce, alice, 10 ether);

        vm.prank(owner);
        dst.pause();

        vm.prank(alice);
        vm.expectRevert(); // EnforcedPause
        dst.burnToUnlock(1 ether, SEPOLIA, alice);

        vm.prank(owner);
        vm.expectRevert(); // EnforcedPause
        dst.mintWrapped(SEPOLIA, 99, alice, 1 ether);

        // bAGM itself still transfers while the bridge is paused.
        vm.prank(alice);
        dst.transfer(bob, 3 ether);
        assertEq(dst.balanceOf(bob), 3 ether);

        vm.prank(owner);
        dst.unpause();
        vm.prank(alice);
        dst.burnToUnlock(1 ether, SEPOLIA, alice);
    }

    function test_setAgmToken_onceOnly() public {
        // dst was deployed with zero: owner may set it once.
        vm.prank(owner);
        dst.setAgmToken(address(agm));
        assertEq(address(dst.agmToken()), address(agm));

        vm.prank(owner);
        vm.expectRevert(AgmBridge.AgmTokenAlreadySet.selector);
        dst.setAgmToken(address(agm));
    }

    function test_setRelayer_rotatesMintRights() public {
        vm.prank(owner);
        dst.setRelayer(bob);

        vm.prank(owner);
        vm.expectRevert(AgmBridge.NotRelayer.selector);
        dst.mintWrapped(SEPOLIA, 0, alice, 1 ether);

        vm.prank(bob);
        dst.mintWrapped(SEPOLIA, 0, alice, 1 ether);
        assertEq(dst.balanceOf(alice), 1 ether);
    }
}
