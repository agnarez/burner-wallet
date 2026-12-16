# AGM contract suite (testnet only)

Built 2026-12-17, approved by agnarez. **Not deployed.** Solidity 0.8.24,
OpenZeppelin 5.7 (`tokens/lib`), Foundry tests in `tokens/test/agm/`.

Interpretation: **AGM ERC20 is tradeable; the soulbound pieces are separate
contracts** (sAGM credential token + AGM soulbound NFT).

| Contract | What it is | Constructor args |
|---|---|---|
| `AgmToken.sol` | ERC20 "Agna Muse" / AGM, fixed supply minted once to owner, no mint after, no tax/blacklist/pause, `logoURI` + owner `setLogoURI`, holder `burn` | `(address initialOwner, uint256 totalSupply, string logoURI)` |
| `AgmSoulboundToken.sol` | ERC20-shaped credential "Agna Muse Soulbound" / sAGM, **decimals 0** (whole credentials), owner mints, transfer/transferFrom/approve always revert, burn by holder or owner (revoke) | `(address initialOwner)` |
| `AgmSoulboundNFT.sol` | ERC721 "Agna Muse" / AGM, owner mints auto tokenIds from 1, transfer-locked via `_update` (mint/burn only), approvals revert, burn by holder or owner, `tokenURI = baseURI + tokenId` | `(address initialOwner, string baseURI)` |
| `WrappedNative.sol` | WETH9-style 1:1 wrapper for a native coin | `(string name, string symbol)` e.g. `("Wrapped DOGE","WDOGE")` |
| `AgmBridge.sol` | Lock/mint bridge; the bridge itself is ERC20 "Bridged Agna Muse" / bAGM on its chain. Pausable, ReentrancyGuard, SafeERC20, replay protection per `(srcChainId, nonce)` | `(address initialOwner, address agmTokenOrZero, string logoURI)` |

Metadata: `assets/agm/nft-metadata.json`,
`assets/agm/agm-tokenlist.json` (chain entries are zero-address
**placeholders to fill post-deploy**; sAGM is deliberately not listed —
it is a non-tradeable credential).

## Bridge flow (Sepolia 11155111 <-> Base Sepolia 84532)

Deploy per chain: `AgmToken` first, then `AgmBridge(owner, agmToken, logoURI)`
(or deploy the bridge with `agmToken = address(0)` and call `setAgmToken`
once later). Owner starts as relayer; rotate with `setRelayer`.

1. Sepolia: `agm.approve(bridge, amount)` then
   `bridge.lock(agm, amount, 84532, recipient)` → `Locked` event + nonce.
2. Relayer (burner) on Base Sepolia:
   `bridge.mintWrapped(11155111, nonce, recipient, amount)` → bAGM minted.
3. Return: `bridge.burnToUnlock(amount, 11155111, recipient)` on Base
   Sepolia → `Burned` event + nonce.
4. Relayer on Sepolia: `bridge.unlock(84532, nonce, recipient, amount)`
   → locked AGM released.

Each `(srcChainId, nonce)` can mint/unlock at most once; lock and burn
nonces are independent counters. `pause()` halts bridge operations only —
bAGM transfers keep working.

## Trust warning

This is a **trusted-relayer** bridge: nothing on-chain proves a lock/burn
happened on the source chain. Whoever holds the relayer key can mint
unbacked bAGM and drain locked AGM (each nonce once). Fine for testnet
farming/build footprint; **never deploy this design to mainnet** without a
real verification scheme (light client / threshold signatures / ZK proof).
