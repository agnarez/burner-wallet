#!/usr/bin/env node
// agm-sniper.cjs — AGM buy/sell round-trip volume engine on our own AGM pairs.
//
// Reads tokens/deployments/agm-registry.json fresh before every chain (chains
// still being deployed simply appear later; incomplete chains are skipped).
// One round = buy AGM with native (or USDC token on Arc) via the chain's own
// dexRouter, then sell 90% of what was bought back. Testnet only.
//
// Trade size: 0.05% of the pool's native/quote reserve, capped so cumulative
// net float (sum of buyIn - sellOut, checkpointed in state) never exceeds
// the live float cap. Chain pauses when native balance <= fuelFloor,
// when gas price exceeds the per-chain cap, or when the float cap is hit.
//
// ADAPTIVE QUOTA (2026-12-18, agnarez: "Always Adapt"): the 25% quota rule
// itself NEVER changes, but it is computed live instead of from the static
// deploy-time registry numbers:
//   totalNative = wallet native/quote balance + pool native reserve (seed)
//   quota25     = 25% of totalNative        (seed + float <= quota25)
//   targetSeed  = 65% of quota25            (35% left as float headroom)
//   floatCap    = quota25 - current seed reserve
// Once per pass (round 1), if the seed reserve is >15% below targetSeed
// (balance grew, e.g. a faucet drip), liquidity is topped up toward target:
// add = min(target-seed, quota-seed-floatUsed, 95% of wallet-above-floor,
// AGM-inventory limit). The AGM limit binds in practice: adding liquidity
// needs AGM proportional to the reserve ratio, and the burner holds only
// the unseeded remainder, so at most 90% of its AGM balance is committed
// per top-up. Top-ups require add >= 5% of reserve and observe a 6h
// per-chain cooldown (state lastAdaptAt) so inventory is not drained in
// small bites; net-buy AGM accumulation rebuilds inventory between top-ups.
// If balance shrinks, liquidity is NEVER removed automatically: top-ups
// simply stop and the float cap shrinks (pausing trading if floatUsed
// already exceeds it). Registry quota25/lpSeed are now historical only.
//
// Safety:
//   - Kill-switch: if ~/workspace/goals/burner-wallet/hidden_files/
//     agm-sniper-KILL exists, exit immediately (checked before every
//     chain, round and tx).
//   - Per-chain lock file + checkpoint JSON (rounds, volume, float, last tx,
//     errors) in hidden_files/agm-sniper-state.json; heartbeat JSON alongside.
//   - Nonce fetched fresh (pending) for every tx; receipt awaited; a tx is
//     NEVER resent blindly — on send/wait errors the round aborts and the
//     hash (if broadcast) is recorded for manual inspection.
//   - HTTP 429 from an RPC stops that chain's run immediately (no retry).
//     Other RPC read errors get exponential backoff (1s/2s/4s + jitter).
//   - Slippage: buy minOut = 95% of quote, sell minOut = 90% of quote.
//   - Exact-amount approvals only (never unlimited).
//   - Burner key loaded exactly like tokens/script/deploy-agm.cjs loadKey();
//     never logged. --dry does not load the key at all.
//
// Usage:
//   node sniper/agm-sniper.cjs [--chain <key>|all] [--rounds N] [--dry]
// Defaults: --chain all --rounds 20. --dry = quote-only, sends nothing,
// writes only the heartbeat file (no lock, no checkpoint mutation).
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const REPO = path.resolve(__dirname, "..");
const REGISTRY = path.join(REPO, "tokens", "deployments", "agm-registry.json");
const HIDDEN = path.join(process.env.HOME, "workspace", "goals", "burner-wallet", "hidden_files");
const KILL_FILE = path.join(HIDDEN, "agm-sniper-KILL");
const STATE_FILE = path.join(HIDDEN, "agm-sniper-state.json");
const HEARTBEAT_FILE = path.join(HIDDEN, "agm-sniper-heartbeat.json");
const BURNER = "0x6F311641923246e7f4fE2F1F679c75f4DE107621";
// Explicit generous gas limits (unused gas is refunded; per-chain gas-price
// caps still bound cost). Auto-estimates proved too tight on Sepolia: sell
// txs reverted using ~99% of the estimated limit (e.g. 248,254/250,996 on
// 0x6e9c34ab…b0d4) while a successful sell used 155,097 — the estimate
// varies with state, so never trade on a bare estimate again.
const GAS_APPROVE = 300000n;
const GAS_SWAP = 600000n;
const GAS_ADDLIQ = 800000n;
// Adaptive-quota constants (see header). Percentages are integers.
const ADAPT_TARGET_SEED_PCT = 65n;   // target seed = 65% of quota25
const ADAPT_TRIGGER_PCT = 85n;       // top up only if seed < 85% of target
const ADAPT_MIN_ADD_PCT = 5n;        // ...and add >= 5% of current reserve
const ADAPT_AGM_USE_PCT = 90n;       // commit at most 90% of AGM inventory
const ADAPT_COOLDOWN_MS = 6 * 3600 * 1000;
// Volume upgrade 2026-12-18 (agnarez: "minimum costs but bigger transactions
// volumes - no self transfer and only EOA"): pipelined nonce-ordered sends
// with async receipt verification, and trade size cut 5x (0.05% -> 0.01% of
// pool native reserve) so net float spend per round drops ~5x and each
// faucet claim buys ~5x more rounds. Quota 25% and 65/35 split UNCHANGED.
const TRADE_DIVISOR = 10000n;      // trade = nativeReserve / 10000 (0.01%)
const PIPELINE_INFLIGHT = 20;      // max unconfirmed txs per chain

// Chain RPC map + defaults. Registry values (fuelFloor, addresses, quota)
// override defaults; defaults only cover chains not yet in the registry.
// gasCapGwei: skip the round if live gas price is above this.
// Arc: native gas token is USDC (18-dec native view); the pair quote is the
// USDC ERC-20 at 0x3600..0000 with 6 decimals (tokenQuote path, like deploy).
const CHAINS = {
  "sepolia":           { id: 11155111, rpc: "https://ethereum-sepolia-rpc.publicnode.com", native: "ETH",   fuelFloor: "0.01",   gasCapGwei: 50 },
  "base-sepolia":      { id: 84532,    rpc: "https://sepolia.base.org",                    native: "ETH",   fuelFloor: "0.002",  gasCapGwei: 50 },
  "arc-testnet":       { id: 5042002,  rpc: "https://arc-testnet-rpc.publicnode.com",      native: "USDC",  fuelFloor: "100",    gasCapGwei: 500, tokenQuote: true, quoteDecimals: 6, wrapped: "0x3600000000000000000000000000000000000000" },
  "robinhood-testnet": { id: 46630,    rpc: "https://rpc.testnet.chain.robinhood.com",     native: "ETH",   fuelFloor: "0.001",  gasCapGwei: 1 },
  "litvm-testnet":     { id: 4441,     rpc: "https://rpc.testnet.liteforge.zeeve.net/",    native: "zkLTC", fuelFloor: "0.2",    gasCapGwei: 1 },
  "dogeos-testnet":    { id: 6281971,  rpc: "https://rpc.testnet.dogeos.com/",             native: "DOGE",  fuelFloor: "5",      gasCapGwei: 1, inflight: 8 }, // txpool full >~16 pending (2026-12-18)
  "giwa-sepolia":      { id: 91342,    rpc: "https://sepolia-rpc.giwa.io",                 native: "ETH",   fuelFloor: "0.005",  gasCapGwei: 50 },
};

const ROUTER_ABI = [
  "function WETH() view returns (address)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256 amountA, uint256 amountB, uint256 liquidity)",
  "function addLiquidityETH(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) payable returns (uint256 amountToken, uint256 amountETH, uint256 liquidity)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
];
const PAIR_ABI = [
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
];

class KillSwitch extends Error {}
class RateLimited extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const lc = (a) => String(a || "").toLowerCase();

function parseArgs(argv) {
  const args = { chain: "all", rounds: 20, dry: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry") args.dry = true;
    else if (a === "--chain") args.chain = argv[++i];
    else if (a === "--rounds") args.rounds = Number(argv[++i]);
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error("unknown arg: " + a);
  }
  if (!Number.isInteger(args.rounds) || args.rounds < 1 || args.rounds > 1000)
    throw new Error("--rounds must be an integer 1..1000");
  if (args.chain !== "all" && !CHAINS[args.chain])
    throw new Error("unknown --chain " + args.chain + " (known: all," + Object.keys(CHAINS).join(",") + ")");
  return args;
}

// Same key loading as tokens/script/deploy-agm.cjs loadKey(). Never logged.
function loadKey() {
  const p = path.join(process.env.HOME, "workspace/user/files/burner_wallet_backup__JSON__0_mnno.json");
  return JSON.parse(fs.readFileSync(p, "utf8")).chains.ethereum_evm.privateKey;
}

function loadRegistry() {
  return JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
}

function checkKill() {
  if (fs.existsSync(KILL_FILE)) throw new KillSwitch("kill-switch file exists: " + KILL_FILE);
}

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function heartbeat(status, chain, round) {
  try {
    const hb = { pid: process.pid, updatedAt: nowIso(), status, chain: chain || null, round: round ?? null };
    atomicWriteJson(HEARTBEAT_FILE, hb);
    // Parallel mode: one process per chain, so also write a per-chain
    // heartbeat that sibling processes cannot overwrite.
    if (chain) atomicWriteJson(path.join(HIDDEN, "agm-sniper-heartbeat-" + chain + ".json"), hb);
  } catch (e) { console.error("heartbeat write failed:", e.message); }
}

// ---- checkpoint state -------------------------------------------------------
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s && typeof s === "object" && s.chains) return s;
  } catch { /* fresh state below */ }
  return { version: 1, updatedAt: null, chains: {} };
}
function chainState(state, key) {
  if (!state.chains[key]) {
    state.chains[key] = {
      rounds: 0, volumeNative: "0", volumeBuyNative: "0", volumeSellNative: "0",
      volumeAgm: "0", floatNative: "0", lastTx: null, lastRoundAt: null,
      lastAdaptAt: null, adaptTopUps: 0, adaptVolumeNative: "0",
      status: "new", lock: null, errors: [],
    };
  }
  return state.chains[key];
}
// Chains this process owns (set in main). Parallel mode runs one process
// per chain; saveState merges only owned chains into the shared state file
// under a mkdir lock so sibling processes never clobber each other.
const OWNED_CHAINS = new Set();
function saveState(state) {
  state.updatedAt = nowIso();
  if (OWNED_CHAINS.size === 0) { atomicWriteJson(STATE_FILE, state); return; }
  const lockDir = path.join(HIDDEN, "agm-state.lockdir");
  let locked = false;
  for (let i = 0; i < 200 && !locked; i++) {
    try { fs.mkdirSync(lockDir); locked = true; }
    catch {
      // Break a stale lock (>10s: holder died mid-save).
      try {
        const age = Date.now() - fs.statSync(lockDir).mtimeMs;
        if (age > 10000) fs.rmdirSync(lockDir);
      } catch { /* raced */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const disk = loadState();
    for (const k of OWNED_CHAINS) if (state.chains[k]) disk.chains[k] = state.chains[k];
    disk.updatedAt = state.updatedAt;
    atomicWriteJson(STATE_FILE, disk);
    // Keep our in-memory copy of sibling chains fresh for reporting.
    for (const k of Object.keys(disk.chains)) if (!OWNED_CHAINS.has(k)) state.chains[k] = disk.chains[k];
  } finally {
    if (locked) { try { fs.rmdirSync(lockDir); } catch { /* gone */ } }
  }
}
function recordError(cs, message) {
  cs.errors.push({ at: nowIso(), message: String(message).slice(0, 500) });
  if (cs.errors.length > 20) cs.errors = cs.errors.slice(-20);
}

// ---- per-chain lock file ----------------------------------------------------
function acquireLock(key) {
  const file = path.join(HIDDEN, "agm-sniper-" + key + ".lock");
  fs.mkdirSync(HIDDEN, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, chain: key, acquiredAt: nowIso() }) + "\n");
      fs.closeSync(fd);
      return file;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // Stale if the holder pid is dead or the lock is >2h old.
      let stale = false;
      try {
        const info = JSON.parse(fs.readFileSync(file, "utf8"));
        const ageMs = Date.now() - Date.parse(info.acquiredAt || 0);
        let alive = false;
        try { process.kill(info.pid, 0); alive = true; } catch { alive = false; }
        stale = !alive || ageMs > 2 * 3600 * 1000;
        if (!stale) return null; // held by a live process
      } catch { stale = true; }
      if (stale) { try { fs.unlinkSync(file); } catch { /* raced */ } }
    }
  }
  return null;
}
function releaseLock(file) {
  if (!file) return;
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (info.pid === process.pid) fs.unlinkSync(file);
  } catch { /* already gone */ }
}

// ---- RPC helpers ------------------------------------------------------------
function is429(e) {
  if (!e) return false;
  if (e.status === 429 || e.code === 429) return true;
  const msg = [e.message, e.shortMessage, e.info && e.info.responseStatus, e.error && e.error.message]
    .filter(Boolean).join(" ");
  return /\b429\b|rate.?limit|too many requests/i.test(msg);
}
// Reads only. Tx sends never go through here (never resend a nonce blindly).
async function rpcRead(label, fn) {
  let delay = 1000;
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (is429(e)) throw new RateLimited(label + ": RPC 429 rate-limited, stopping chain run");
      if (attempt >= 3) throw e;
      console.log("  rpc retry", label, "attempt", attempt, "in", delay, "ms:", (e.shortMessage || e.message || e));
      await sleep(delay + Math.floor(Math.random() * 250));
      delay *= 2;
    }
  }
}

// Balance delta after a confirmed tx. Some RPCs (GIWA observed 2026-12-17:
// buy tx 0x4d55a705… status 1, 178,247.95 AGM Transfer pair->burner in the
// receipt, yet balanceOf right after still returned the pre-buy balance)
// serve stale state reads briefly after the receipt. Poll up to ~16s for a
// positive delta before believing a zero; a genuine zero still returns 0.
async function pollDelta(label, readFn, before, extra = 0n) {
  let delta = (await rpcRead(label, readFn)) - before + extra;
  for (let i = 0; delta <= 0n && i < 8; i++) {
    await sleep(2000);
    delta = (await rpcRead(label + " poll" + (i + 1), readFn)) - before + extra;
    if (delta > 0n) console.log(" ", label, "stale read resolved after", (i + 1) * 2, "s poll");
  }
  return delta;
}

// Send one tx: fresh pending nonce, await receipt, never resend.
// fn(nonce) must return the ethers TransactionResponse.
async function sendTx(provider, label, fn) {
  checkKill();
  const nonce = await rpcRead(label + " nonce", () => provider.getTransactionCount(BURNER, "pending"));
  let tx;
  try {
    tx = await fn(nonce);
  } catch (e) {
    if (is429(e)) throw new RateLimited(label + ": RPC 429 on send, stopping chain run (nonce " + nonce + " NOT resent)");
    const hash = e.transactionHash || e.hash || (e.info && e.info.transactionHash);
    throw new Error(label + " send failed (nonce " + nonce + (hash ? ", hash " + hash : ", no hash") +
      ") — not resent: " + (e.shortMessage || e.message || e));
  }
  console.log(" ", label, "tx", tx.hash, "nonce", nonce);
  let receipt = null;
  try { receipt = await tx.wait(); }
  catch (e) {
    // Broadcast succeeded but waiting failed: poll for the receipt, never resend.
    for (let i = 0; i < 10 && !receipt; i++) {
      await sleep(3000);
      receipt = await provider.getTransactionReceipt(tx.hash).catch(() => null);
    }
    if (!receipt) throw new Error(label + " tx " + tx.hash + " broadcast but receipt unknown — not resent, check manually");
  }
  if (!receipt || receipt.status !== 1) throw new Error(label + " tx " + tx.hash + " reverted");
  return receipt;
}

// ---- one chain --------------------------------------------------------------
async function runChain(key, args, state) {
  const cfg = CHAINS[key];
  const dec = cfg.tokenQuote ? cfg.quoteDecimals : 18;
  const fmtQ = (v) => ethers.formatUnits(v, dec); // quote/native human units
  const cs = chainState(state, key);
  heartbeat(args.dry ? "dry" : "running", key, null);

  // Registry is re-read per chain so chains deployed after process start
  // (or between engine invocations) are picked up automatically.
  const reg = loadRegistry();
  const c = (reg.chains || {})[key];
  if (!c) { console.log(key, "SKIP not in registry yet"); cs.status = "skipped-not-in-registry"; return; }
  const wrapped = c.wrappedNative || cfg.wrapped;
  const missing = ["agm", "dexRouter", "pair"].filter((f) => !c[f]);
  if (!wrapped) missing.push("wrappedNative");
  if (c.poolSeeded !== true) missing.push("poolSeeded");
  if (missing.length) {
    console.log(key, "SKIP incomplete deployment, missing:", missing.join(","));
    cs.status = "skipped-incomplete:" + missing.join(",");
    return;
  }

  // staticNetwork: chainId is known from CHAINS; skipping network detection
  // removes one RPC round-trip per pass (7 parallel loops through the VM
  // proxy were timing out on getNetwork, 2026-12-18).
  const provider = new ethers.JsonRpcProvider(cfg.rpc, cfg.id, { staticNetwork: true });

  const router = new ethers.Contract(c.dexRouter, ROUTER_ABI, provider);
  const pair = new ethers.Contract(c.pair, PAIR_ABI, provider);
  const agm = new ethers.Contract(c.agm, ERC20_ABI, provider);
  const quoteToken = cfg.tokenQuote ? new ethers.Contract(wrapped, ERC20_ABI, provider) : null;

  // Registry carries token0 from deploy; trust it to save 3 RPC calls per
  // pass (7 parallel loops through the VM proxy saturate on call bursts,
  // 2026-12-18). Fetch + validate only when registry lacks token0.
  let nativeIsToken0;
  if (c.token0) {
    nativeIsToken0 = lc(c.token0) === lc(wrapped);
    if (!nativeIsToken0 && lc(c.token0) !== lc(c.agm))
      throw new Error(key + " registry token0 " + c.token0 + " is neither agm nor wrappedNative");
  } else {
    const token0 = await rpcRead(key + " token0", () => pair.token0());
    const routerWrapped = await rpcRead(key + " router.WETH", () => router.WETH());
    if (lc(routerWrapped) !== lc(wrapped))
      throw new Error(key + " router WETH() " + routerWrapped + " != wrappedNative " + wrapped);
    nativeIsToken0 = lc(token0) === lc(wrapped);
  }

  const fuelFloorNative = ethers.parseEther(String(c.fuelFloor ?? cfg.fuelFloor));
  // Fuel floor in quote units (Arc quote is 6-dec USDC; floor is human USDC).
  const fuelFloorQ = cfg.tokenQuote ? fuelFloorNative / 10n ** 12n : fuelFloorNative;
  // Quota/float cap are LIVE (adaptive, see header): computed per round from
  // wallet + pool reserve. Registry quota25/lpSeed are deploy-time history.
  console.log(key, "pair", c.pair, "router", c.dexRouter, "agm", c.agm,
    "| fuelFloor", ethers.formatEther(fuelFloorNative), cfg.native,
    "| adaptive quota25=25%(wallet+seed) targetSeed=65%quota",
    "| floatUsed", fmtQ(BigInt(cs.floatNative)), "| roundsDone", cs.rounds,
    "| adaptTopUps", cs.adaptTopUps || 0);

  let signer = null, routerW = null, agmW = null, quoteW = null;
  if (!args.dry) {
    signer = new ethers.Wallet(loadKey(), provider);
    if (lc(await signer.getAddress()) !== lc(BURNER)) throw new Error("signer != burner");
    routerW = router.connect(signer);
    agmW = agm.connect(signer);
    quoteW = quoteToken ? quoteToken.connect(signer) : null;
  }

  for (let round = 1; round <= args.rounds; round++) {
    checkKill();
    heartbeat(args.dry ? "dry" : "running", key, round);

    // Sequential reads: parallel bursts time out through the VM proxy when
    // all 7 chain loops run at once; sequential single calls get through.
    let balNative = await rpcRead(key + " balance", () => provider.getBalance(BURNER));
    let reserves = await rpcRead(key + " reserves", () => pair.getReserves());
    const feeData = await rpcRead(key + " feeData", () => provider.getFeeData());
    let agmBal = await rpcRead(key + " agmBalance", () => agm.balanceOf(BURNER));
    let quoteBal = cfg.tokenQuote ? await rpcRead(key + " quoteBalance", () => quoteToken.balanceOf(BURNER)) : 0n;
    let nativeReserve = nativeIsToken0 ? reserves[0] : reserves[1];
    let agmReserve = nativeIsToken0 ? reserves[1] : reserves[0];
    const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas ?? null;
    const gasCap = ethers.parseUnits(String(cfg.gasCapGwei), "gwei");

    console.log(key, "round", round + "/" + args.rounds,
      "| nativeBal", ethers.formatEther(balNative), cfg.native,
      "| reserves native", fmtQ(nativeReserve), "agm", ethers.formatEther(agmReserve),
      "| gas", gasPrice === null ? "unknown" : ethers.formatUnits(gasPrice, "gwei") + " gwei (cap " + cfg.gasCapGwei + ")",
      "| agmBal", ethers.formatEther(agmBal));

    if (balNative <= fuelFloorNative) {
      console.log(key, "PAUSED fuel floor: balance", ethers.formatEther(balNative), "<= floor", ethers.formatEther(fuelFloorNative), cfg.native);
      cs.status = "paused-fuel-floor";
      return;
    }
    if (gasPrice === null) { console.log(key, "SKIP round: no gas price from RPC"); cs.status = "skipped-no-gas-price"; return; }
    if (gasPrice > gasCap) {
      console.log(key, "SKIP round: gas", ethers.formatUnits(gasPrice, "gwei"), "gwei > cap", cfg.gasCapGwei, "gwei");
      cs.status = "skipped-gas-cap";
      return;
    }
    // ---- ADAPTIVE QUOTA (live) ----
    // Repair impossible negative float (external inbound, e.g. a faucet drip
    // landing during a sell-proceeds poll, once inflated sellProceeds).
    if (BigInt(cs.floatNative) < 0n) {
      console.log(key, "ADAPT float repair: negative floatNative", fmtQ(BigInt(cs.floatNative)), "-> 0 (external inbound miscount)");
      cs.floatNative = "0";
      if (!args.dry) saveState(state);
    }
    let walletQ = cfg.tokenQuote ? quoteBal : balNative;
    let quota25 = (walletQ + nativeReserve) / 4n;
    let targetSeed = quota25 * ADAPT_TARGET_SEED_PCT / 100n;
    let floatCap = quota25 - nativeReserve;
    if (round === 1) {
      console.log(key, "ADAPT quota25", fmtQ(quota25), cfg.native,
        "| seed(reserve)", fmtQ(nativeReserve), "| targetSeed", fmtQ(targetSeed),
        "| floatCap", fmtQ(floatCap), "| floatUsed", fmtQ(BigInt(cs.floatNative)),
        "| tradeSize", fmtQ(nativeReserve / TRADE_DIVISOR));
      const cooldownLeft = cs.lastAdaptAt ? ADAPT_COOLDOWN_MS - (Date.now() - Date.parse(cs.lastAdaptAt)) : 0;
      if (nativeReserve * 100n < targetSeed * ADAPT_TRIGGER_PCT && cooldownLeft <= 0 && agmReserve > 0n) {
        const floatUsedNow = BigInt(cs.floatNative);
        const agmBudget = agmBal * ADAPT_AGM_USE_PCT / 100n;
        const agmLimitedAdd = agmBudget * nativeReserve / agmReserve;
        const spendable = walletQ > fuelFloorQ ? (walletQ - fuelFloorQ) * 95n / 100n : 0n;
        let add = targetSeed - nativeReserve;
        const quotaRoom = quota25 - nativeReserve - floatUsedNow;
        if (add > quotaRoom) add = quotaRoom;
        if (add > spendable) add = spendable;
        if (add > agmLimitedAdd) add = agmLimitedAdd;
        if (add > 0n && add * 100n >= nativeReserve * ADAPT_MIN_ADD_PCT) {
          const agmNeeded = add * agmReserve / nativeReserve;
          console.log(key, "ADAPT top-up planned: add", fmtQ(add), cfg.native, "+", ethers.formatEther(agmNeeded),
            "AGM | seed", fmtQ(nativeReserve), "->", fmtQ(nativeReserve + add),
            "| tradeSize", fmtQ(nativeReserve / TRADE_DIVISOR), "->", fmtQ((nativeReserve + add) / TRADE_DIVISOR),
            args.dry ? "(DRY, not sent)" : "");
          if (!args.dry) {
            try {
              const dl = Math.floor(Date.now() / 1000) + 600;
              const agmAllow = await rpcRead(key + " adaptAgmAllowance", () => agm.allowance(BURNER, c.dexRouter));
              if (agmAllow < agmNeeded) {
                const rc = await sendTx(provider, key + " adaptAgmApprove", (n) => agmW.approve(c.dexRouter, ethers.MaxUint256, { nonce: n, gasLimit: GAS_APPROVE }));
                cs.lastTx = rc.hash; saveState(state);
              }
              let rc;
              if (cfg.tokenQuote) {
                const qAllow = await rpcRead(key + " adaptQuoteAllowance", () => quoteToken.allowance(BURNER, c.dexRouter));
                if (qAllow < add) {
                  const arc2 = await sendTx(provider, key + " adaptQuoteApprove", (n) => quoteW.approve(c.dexRouter, ethers.MaxUint256, { nonce: n, gasLimit: GAS_APPROVE }));
                  cs.lastTx = arc2.hash; saveState(state);
                }
                rc = await sendTx(provider, key + " adaptAddLiquidity", (n) => routerW.addLiquidity(c.agm, wrapped, agmNeeded, add, agmNeeded * 95n / 100n, add * 95n / 100n, BURNER, dl, { nonce: n, gasLimit: GAS_ADDLIQ }));
              } else {
                rc = await sendTx(provider, key + " adaptAddLiquidityETH", (n) => routerW.addLiquidityETH(c.agm, agmNeeded, agmNeeded * 95n / 100n, add * 95n / 100n, BURNER, dl, { nonce: n, value: add, gasLimit: GAS_ADDLIQ }));
              }
              cs.lastTx = rc.hash;
              cs.lastAdaptAt = nowIso();
              cs.adaptTopUps = (cs.adaptTopUps || 0) + 1;
              cs.adaptVolumeNative = (BigInt(cs.adaptVolumeNative || "0") + add).toString();
              saveState(state);
              console.log(key, "ADAPT top-up done tx", rc.hash, "| seed now ~", fmtQ(nativeReserve + add), cfg.native);
              // Refresh balances/reserves so this pass trades at the new size.
              balNative = await rpcRead(key + " balanceAfterAdapt", () => provider.getBalance(BURNER));
              reserves = await rpcRead(key + " reservesAfterAdapt", () => pair.getReserves());
              agmBal = await rpcRead(key + " agmBalanceAfterAdapt", () => agm.balanceOf(BURNER));
              quoteBal = cfg.tokenQuote ? await rpcRead(key + " quoteBalanceAfterAdapt", () => quoteToken.balanceOf(BURNER)) : 0n;
              nativeReserve = nativeIsToken0 ? reserves[0] : reserves[1];
              agmReserve = nativeIsToken0 ? reserves[1] : reserves[0];
              walletQ = cfg.tokenQuote ? quoteBal : balNative;
              quota25 = (walletQ + nativeReserve) / 4n;
              targetSeed = quota25 * ADAPT_TARGET_SEED_PCT / 100n;
              floatCap = quota25 - nativeReserve;
              console.log(key, "ADAPT refreshed: seed(reserve)", fmtQ(nativeReserve), "| quota25", fmtQ(quota25),
                "| floatCap", fmtQ(floatCap), "| tradeSize", fmtQ(nativeReserve / TRADE_DIVISOR), cfg.native);
            } catch (e) {
              if (e instanceof KillSwitch || e instanceof RateLimited) throw e;
              // Cooldown on failure too: never retry-loop a reverting top-up.
              cs.lastAdaptAt = nowIso();
              recordError(cs, "adapt top-up failed: " + (e.shortMessage || e.message || e));
              saveState(state);
              console.error(key, "ADAPT top-up failed (cooldown set, trading continues):", e.shortMessage || e.message || e);
            }
          }
        } else {
          console.log(key, "ADAPT no top-up: computed add", fmtQ(add > 0n ? add : 0n), cfg.native,
            "below", ADAPT_MIN_ADD_PCT.toString() + "% of reserve or no quota/spendable/AGM room");
        }
      } else if (round === 1 && nativeReserve * 100n < targetSeed * ADAPT_TRIGGER_PCT && cooldownLeft > 0) {
        console.log(key, "ADAPT seed below target but cooldown", Math.ceil(cooldownLeft / 60000), "min left — no top-up");
      }
    }

    // Trade size: 0.01% of pool native reserve, capped by remaining float
    // allowance and by spendable balance (never spend into the fuel floor).
    let trade = nativeReserve / TRADE_DIVISOR; // 0.01%
    const floatUsed = BigInt(cs.floatNative);
    const floatRemaining = floatCap - floatUsed;
    if (floatRemaining <= 0n) {
      console.log(key, "PAUSED float cap reached: used", fmtQ(floatUsed), "cap", fmtQ(floatCap), cfg.native);
      cs.status = "paused-float-cap";
      return;
    }
    if (trade > floatRemaining) trade = floatRemaining;
    if (cfg.tokenQuote) {
      console.log("  quote (USDC token) balance", fmtQ(quoteBal));
      if (trade > quoteBal) trade = quoteBal;
    } else {
      const spendable = (balNative - fuelFloorNative) * 95n / 100n; // keep floor + gas headroom
      if (trade > spendable) trade = spendable;
    }
    if (trade <= 0n) { console.log(key, "SKIP round: computed trade size is 0"); cs.status = "skipped-zero-trade"; return; }

    const deadline = Math.floor(Date.now() / 1000) + 600;
    const buyQuote = await rpcRead(key + " buyQuote", () => router.getAmountsOut(trade, [wrapped, c.agm]));
    const quotedAgm = buyQuote[1];
    const buyMinOut = quotedAgm * 95n / 100n;
    const quotedSellAgm = quotedAgm * 90n / 100n;
    const sellQuote = await rpcRead(key + " sellQuote", () => router.getAmountsOut(quotedSellAgm, [c.agm, wrapped]));
    console.log("  trade", fmtQ(trade), cfg.native, "-> quote", ethers.formatEther(quotedAgm), "AGM",
      "(buy minOut 95% =", ethers.formatEther(buyMinOut), ")",
      "| sell 90% =", ethers.formatEther(quotedSellAgm), "AGM -> quote", fmtQ(sellQuote[1]), cfg.native,
      "(sell minOut 90% =", fmtQ(sellQuote[1] * 90n / 100n), ")",
      "| float after buy would be", fmtQ(floatUsed + trade), "/", fmtQ(floatCap));

    if (args.dry) {
      console.log(key, "DRY quote-only round", round, "ok — no tx sent");
      cs.status = "dry-ok";
      continue; // dry still walks --rounds quotes (reserves unchanged)
    }


    // ---- PIPELINED ROUNDS (volume upgrade 2026-12-18) ----
    // Buy/sell swaps only, single burner EOA, no self-transfers. Rounds are
    // simulated locally against pool reserves (V2 constant-product, 0.3%
    // fee) so sends need no per-round quote/balance RPCs; txs are sent
    // nonce-ordered without blocking on receipts, bounded in-flight, and
    // every receipt is verified async before its round is counted.
    // minOut protection (buy 95%, sell 90% of simulated quote) guards any
    // simulation drift; sell amount comes from inventory if drift occurs.
    if (!args.dry) {
      if (cfg.tokenQuote) {
        const allowance = await rpcRead(key + " quoteAllowance", () => quoteToken.allowance(BURNER, c.dexRouter));
        if (allowance < trade * BigInt(args.rounds)) {
          const rc = await sendTx(provider, key + " quoteApprove", (n) => quoteW.approve(c.dexRouter, ethers.MaxUint256, { nonce: n, gasLimit: GAS_APPROVE }));
          cs.lastTx = rc.hash; saveState(state);
        }
      }
      const agmAllowance0 = await rpcRead(key + " agmAllowance", () => agm.allowance(BURNER, c.dexRouter));
      if (agmAllowance0 < quotedAgm * BigInt(args.rounds)) {
        const rc = await sendTx(provider, key + " agmApprove", (n) => agmW.approve(c.dexRouter, ethers.MaxUint256, { nonce: n, gasLimit: GAS_APPROVE }));
        cs.lastTx = rc.hash; saveState(state);
      }
      const feeOverrides = feeData.maxFeePerGas
        ? { maxFeePerGas: feeData.maxFeePerGas, maxPriorityFeePerGas: feeData.maxPriorityFeePerGas ?? feeData.maxFeePerGas }
        : { gasPrice };
      const amountOut = (amtIn, rIn, rOut) => (amtIn * 997n * rOut) / (rIn * 1000n + amtIn * 997n);
      let simNative = nativeReserve, simAgm = agmReserve;
      let projFloat = floatUsed;
      let nonce = await rpcRead(key + " pipelineNonce", () => provider.getTransactionCount(BURNER, "pending"));
      const pending = [];
      let verifiedRounds = 0, failedRounds = 0, floatDelta = 0n, volBuy = 0n, volSell = 0n, volAgm = 0n, lastHash = null;
      const buyOk = new Map();
      async function verifyOldest() {
        const e = pending.shift();
        let receipt = null;
        try { receipt = await provider.waitForTransaction(e.hash, 1, 180000); } catch { receipt = null; }
        if (!receipt) {
          failedRounds++; recordError(cs, "pipeline " + e.kind + " receipt unknown " + e.hash);
          console.error(key, "pipeline", e.kind, "receipt UNKNOWN", e.hash, "- round not counted");
          return;
        }
        if (receipt.status !== 1) {
          failedRounds++; recordError(cs, "pipeline " + e.kind + " reverted " + e.hash);
          console.error(key, "pipeline", e.kind, "REVERTED", e.hash, "gasUsed", receipt.gasUsed.toString());
          if (e.kind === "sell" && buyOk.get(e.round)) floatDelta += e.trade; // buy landed, sell failed: float spent
          return;
        }
        if (e.kind === "buy") { buyOk.set(e.round, true); return; }
        // sell verified + buy verified => round counted only now
        if (buyOk.get(e.round)) {
          verifiedRounds++;
          floatDelta += e.trade - e.proceeds;
          volBuy += e.trade; volSell += e.proceeds; volAgm += e.bought + e.sellAmt;
        }
      }
      const totalRounds = args.rounds - round + 1;
      let sentRounds = 0, sendError = null;
      // Pre-sign all rounds locally (simulation above), then broadcast in
      // concurrent batches: send latency through the proxy, not block time,
      // is the bottleneck. Nonces are preassigned in order; a failed
      // broadcast stops the pass and pending receipts still drain.
      const iface = router.interface;
      const signed = [];
      for (let i = 0; i < totalRounds; i++) {
        checkKill();
        if (projFloat + trade > floatCap) {
          console.log(key, "pipeline stop: projected float", fmtQ(projFloat + trade), "> cap", fmtQ(floatCap), cfg.native);
          break;
        }
        const boughtSim = amountOut(trade, simNative, simAgm);
        const sellAmtSim = boughtSim * 90n / 100n;
        const proceedsSim = amountOut(sellAmtSim, simAgm - boughtSim, simNative + trade);
        const dl = Math.floor(Date.now() / 1000) + 1800;
        const buyData = cfg.tokenQuote
          ? iface.encodeFunctionData("swapExactTokensForTokens", [trade, boughtSim * 95n / 100n, [wrapped, c.agm], BURNER, dl])
          : iface.encodeFunctionData("swapExactETHForTokens", [boughtSim * 95n / 100n, [wrapped, c.agm], BURNER, dl]);
        const sellData = cfg.tokenQuote
          ? iface.encodeFunctionData("swapExactTokensForTokens", [sellAmtSim, proceedsSim * 90n / 100n, [c.agm, wrapped], BURNER, dl])
          : iface.encodeFunctionData("swapExactTokensForETH", [sellAmtSim, proceedsSim * 90n / 100n, [c.agm, wrapped], BURNER, dl]);
        const base = { to: c.dexRouter, gasLimit: GAS_SWAP, chainId: cfg.id, ...feeOverrides };
        signed.push({ kind: "buy", round: i, trade,
          raw: await signer.signTransaction({ ...base, data: buyData, value: cfg.tokenQuote ? 0n : trade, nonce: nonce++ }) });
        signed.push({ kind: "sell", round: i, trade, proceeds: proceedsSim, bought: boughtSim, sellAmt: sellAmtSim,
          raw: await signer.signTransaction({ ...base, data: sellData, value: 0n, nonce: nonce++ }) });
        simNative = simNative + trade - proceedsSim;
        simAgm = simAgm - boughtSim + sellAmtSim;
        projFloat += trade - proceedsSim;
        sentRounds++;
      }
      const BROADCAST_BATCH = 10;
      let broadcastFailed = false;
      for (let b = 0; b < signed.length && !broadcastFailed; b += BROADCAST_BATCH) {
        checkKill();
        const batch = signed.slice(b, b + BROADCAST_BATCH);
        const results = await Promise.allSettled(batch.map(async (e) => {
          for (let attempt = 1; ; attempt++) {
            try { return await provider.broadcastTransaction(e.raw); }
            catch (err) {
              if (/txpool is full/i.test(err.message || "") && attempt < 10) { await sleep(2000); continue; }
              if (/already known/i.test(err.message || "")) return { hash: ethers.keccak256(e.raw) };
              throw err;
            }
          }
        }));
        for (let j = 0; j < batch.length; j++) {
          const r = results[j];
          if (r.status === "fulfilled") {
            pending.push({ ...batch[j], hash: r.value.hash });
            lastHash = r.value.hash;
          } else {
            broadcastFailed = true;
            const msg = r.reason.shortMessage || r.reason.message || String(r.reason);
            sendError = is429(r.reason)
              ? new RateLimited(key + ": RPC 429 in pipeline broadcast, stopping chain run")
              : new Error(key + " pipeline broadcast failed (round " + batch[j].round + " " + batch[j].kind + "): " + msg);
            recordError(cs, sendError.message);
            console.error(key, "pipeline broadcast error:", sendError.message);
          }
        }
        while (pending.length >= (cfg.inflight ?? PIPELINE_INFLIGHT)) await verifyOldest();
      }
      while (pending.length) await verifyOldest();
      cs.floatNative = (floatUsed + floatDelta).toString();
      cs.volumeBuyNative = (BigInt(cs.volumeBuyNative) + volBuy).toString();
      cs.volumeSellNative = (BigInt(cs.volumeSellNative) + volSell).toString();
      cs.volumeNative = (BigInt(cs.volumeNative) + volBuy + volSell).toString();
      cs.volumeAgm = (BigInt(cs.volumeAgm) + volAgm).toString();
      cs.rounds += verifiedRounds;
      if (verifiedRounds > 0) cs.lastRoundAt = nowIso();
      if (lastHash) cs.lastTx = lastHash;
      cs.status = failedRounds > 0 ? "error" : (projFloat + trade > floatCap ? "paused-float-cap" : "idle-rounds-complete");
      saveState(state);
      console.log(key, "pipeline done: sent", sentRounds, "rounds, verified", verifiedRounds,
        "failed", failedRounds, "| net float now", fmtQ(BigInt(cs.floatNative)), "/", fmtQ(floatCap),
        "| total rounds", cs.rounds, "| volume", fmtQ(BigInt(cs.volumeNative)), cfg.native,
        "| lastTx", lastHash);
      if (sendError instanceof RateLimited) throw sendError;
      return;
    }

    // ---- BUY ----
    if (cfg.tokenQuote) {
      const allowance = await rpcRead(key + " quoteAllowance", () => quoteToken.allowance(BURNER, c.dexRouter));
      if (allowance < trade) {
        const rc = await sendTx(provider, key + " quoteApprove", (n) => quoteW.approve(c.dexRouter, ethers.MaxUint256, { nonce: n, gasLimit: GAS_APPROVE }));
        cs.lastTx = rc.hash; saveState(state);
      }
    }
    const agmBefore = await rpcRead(key + " agmBefore", () => agm.balanceOf(BURNER));
    const buyRc = cfg.tokenQuote
      ? await sendTx(provider, key + " buy", (n) => routerW.swapExactTokensForTokens(trade, buyMinOut, [wrapped, c.agm], BURNER, deadline, { nonce: n, gasLimit: GAS_SWAP }))
      : await sendTx(provider, key + " buy", (n) => routerW.swapExactETHForTokens(buyMinOut, [wrapped, c.agm], BURNER, deadline, { nonce: n, value: trade, gasLimit: GAS_SWAP }));
    cs.lastTx = buyRc.hash;
    let bought = await pollDelta(key + " agmAfterBuy", () => agm.balanceOf(BURNER), agmBefore);
    if (bought <= 0n) throw new Error(key + " buy " + buyRc.hash + " received 0 AGM");
    if (bought > quotedAgm * 105n / 100n) {
      console.log("  bought delta", ethers.formatEther(bought), "AGM exceeds quote+5% (external inbound?) — capping at quote", ethers.formatEther(quotedAgm));
      bought = quotedAgm;
    }
    // Checkpoint float immediately after buy, so a crash before the sell
    // still counts the spent native against the quota float.
    cs.floatNative = (BigInt(cs.floatNative) + trade).toString();
    cs.volumeBuyNative = (BigInt(cs.volumeBuyNative) + trade).toString();
    cs.volumeNative = (BigInt(cs.volumeNative) + trade).toString();
    saveState(state);
    console.log("  bought", ethers.formatEther(bought), "AGM for", fmtQ(trade), cfg.native);

    // ---- SELL 90% of bought ----
    const sellAmt = bought * 90n / 100n;
    const sellQuote2 = await rpcRead(key + " sellQuote2", () => router.getAmountsOut(sellAmt, [c.agm, wrapped]));
    const sellMinOut = sellQuote2[1] * 90n / 100n;
    const agmAllowance = await rpcRead(key + " agmAllowance", () => agm.allowance(BURNER, c.dexRouter));
    if (agmAllowance < sellAmt) {
      const rc = await sendTx(provider, key + " agmApprove", (n) => agmW.approve(c.dexRouter, ethers.MaxUint256, { nonce: n, gasLimit: GAS_APPROVE }));
      cs.lastTx = rc.hash; saveState(state);
    }
    let sellProceeds;
    if (cfg.tokenQuote) {
      const qBefore = await rpcRead(key + " quoteBeforeSell", () => quoteToken.balanceOf(BURNER));
      const rc = await sendTx(provider, key + " sell", (n) => routerW.swapExactTokensForTokens(sellAmt, sellMinOut, [c.agm, wrapped], BURNER, deadline, { nonce: n, gasLimit: GAS_SWAP }));
      cs.lastTx = rc.hash;
      sellProceeds = await pollDelta(key + " quoteAfterSell", () => quoteToken.balanceOf(BURNER), qBefore);
    } else {
      const balBefore = await rpcRead(key + " balBeforeSell", () => provider.getBalance(BURNER));
      const rc = await sendTx(provider, key + " sell", (n) => routerW.swapExactTokensForETH(sellAmt, sellMinOut, [c.agm, wrapped], BURNER, deadline, { nonce: n, gasLimit: GAS_SWAP }));
      cs.lastTx = rc.hash;
      const gasCost = rc.gasUsed * (rc.gasPrice ?? 0n);
      // exact proceeds, gas added back (pollDelta guards stale balance reads)
      sellProceeds = await pollDelta(key + " balAfterSell", () => provider.getBalance(BURNER), balBefore, gasCost);
    }
    if (sellProceeds < 0n) sellProceeds = 0n;
    if (sellProceeds > sellQuote2[1] * 105n / 100n) {
      console.log("  sell proceeds delta", fmtQ(sellProceeds), cfg.native, "exceeds quote+5% (external inbound?) — capping at quote", fmtQ(sellQuote2[1]));
      sellProceeds = sellQuote2[1];
    }
    cs.floatNative = (BigInt(cs.floatNative) - sellProceeds).toString();
    cs.volumeSellNative = (BigInt(cs.volumeSellNative) + sellProceeds).toString();
    cs.volumeNative = (BigInt(cs.volumeNative) + sellProceeds).toString();
    cs.volumeAgm = (BigInt(cs.volumeAgm) + bought + sellAmt).toString();
    cs.rounds += 1;
    cs.lastRoundAt = nowIso();
    cs.status = "running";
    saveState(state);
    console.log(key, "round", round, "done: sold", ethers.formatEther(sellAmt), "AGM for", fmtQ(sellProceeds), cfg.native,
      "| net float now", fmtQ(BigInt(cs.floatNative)), "/", fmtQ(floatCap),
      "| total rounds", cs.rounds, "| volume", fmtQ(BigInt(cs.volumeNative)), cfg.native);
  }
  if (cs.status === "running" || args.dry) cs.status = args.dry ? "dry-ok" : "idle-rounds-complete";
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log("Usage: node sniper/agm-sniper.cjs [--chain <key>|all] [--rounds N] [--dry]");
    console.log("Chains:", Object.keys(CHAINS).join(", "));
    console.log("Kill-switch file:", KILL_FILE);
    return;
  }
  checkKill();
  const keys = args.chain === "all" ? Object.keys(CHAINS) : [args.chain];
  for (const k of keys) OWNED_CHAINS.add(k);
  const state = loadState();
  console.log("agm-sniper", nowIso(), "chains:", keys.join(","), "rounds/chain:", args.rounds, args.dry ? "DRY (quote-only)" : "LIVE");
  heartbeat(args.dry ? "dry" : "starting", null, null);

  for (const key of keys) {
    checkKill();
    const cs = chainState(state, key);
    let lockFile = null;
    if (!args.dry) {
      lockFile = acquireLock(key);
      if (!lockFile) { console.log(key, "SKIP locked by another live process"); continue; }
      cs.lock = { pid: process.pid, acquiredAt: nowIso() };
      saveState(state);
    }
    try {
      await runChain(key, args, state);
    } catch (e) {
      if (e instanceof KillSwitch) throw e;
      // 429 stops this chain's run; other chains (other RPCs) may continue.
      console.error(key, e instanceof RateLimited ? "RATE-LIMITED:" : "ERROR:", e.shortMessage || e.message || e);
      cs.status = e instanceof RateLimited ? "stopped-429" : "error";
      recordError(cs, e.shortMessage || e.message || e);
    } finally {
      cs.lock = null;
      if (!args.dry) saveState(state);
      releaseLock(lockFile);
    }
  }
  heartbeat("idle", null, null);
  console.log("agm-sniper done", nowIso());
}

main().catch((e) => {
  if (e instanceof KillSwitch) { console.log("agm-sniper stopped:", e.message); process.exit(0); }
  console.error("FATAL", e.shortMessage || e.message || e);
  process.exit(1);
});
