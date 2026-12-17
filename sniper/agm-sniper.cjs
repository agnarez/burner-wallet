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
// registry quota25 - lpSeed. Chain pauses when native balance <= fuelFloor,
// when gas price exceeds the per-chain cap, or when the float cap is hit.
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
  "dogeos-testnet":    { id: 6281971,  rpc: "https://rpc.testnet.dogeos.com/",             native: "DOGE",  fuelFloor: "5",      gasCapGwei: 1 },
  "giwa-sepolia":      { id: 91342,    rpc: "https://sepolia-rpc.giwa.io",                 native: "ETH",   fuelFloor: "0.005",  gasCapGwei: 50 },
};

const ROUTER_ABI = [
  "function WETH() view returns (address)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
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
    atomicWriteJson(HEARTBEAT_FILE, { pid: process.pid, updatedAt: nowIso(), status, chain: chain || null, round: round ?? null });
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
      status: "new", lock: null, errors: [],
    };
  }
  return state.chains[key];
}
function saveState(state) {
  state.updatedAt = nowIso();
  atomicWriteJson(STATE_FILE, state);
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

  const provider = new ethers.JsonRpcProvider(cfg.rpc);
  const net = await rpcRead(key + " network", () => provider.getNetwork());
  if (Number(net.chainId) !== cfg.id) throw new Error(key + " chainId mismatch: rpc=" + net.chainId + " expected=" + cfg.id);

  const router = new ethers.Contract(c.dexRouter, ROUTER_ABI, provider);
  const pair = new ethers.Contract(c.pair, PAIR_ABI, provider);
  const agm = new ethers.Contract(c.agm, ERC20_ABI, provider);
  const quoteToken = cfg.tokenQuote ? new ethers.Contract(wrapped, ERC20_ABI, provider) : null;

  const [token0, token1, routerWrapped] = await Promise.all([
    rpcRead(key + " token0", () => pair.token0()),
    rpcRead(key + " token1", () => pair.token1()),
    rpcRead(key + " router.WETH", () => router.WETH()),
  ]);
  const pairTokens = [lc(token0), lc(token1)].sort().join(",");
  const expectTokens = [lc(c.agm), lc(wrapped)].sort().join(",");
  if (pairTokens !== expectTokens) throw new Error(key + " pair tokens " + pairTokens + " != agm/wrapped " + expectTokens);
  if (lc(routerWrapped) !== lc(wrapped))
    throw new Error(key + " router WETH() " + routerWrapped + " != wrappedNative " + wrapped);
  const nativeIsToken0 = lc(token0) === lc(wrapped);

  const fuelFloorNative = ethers.parseEther(String(c.fuelFloor ?? cfg.fuelFloor));
  // Float cap = quota25 - lpSeed. Registry stores both in human native units
  // (Arc: human USDC). Convert via 18-dec then scale down to quote decimals,
  // so Arc quota strings with >6 decimals never break parseUnits(…,6).
  let floatCap = null;
  if (c.quota25 != null && c.lpSeed != null) {
    const capNative18 = ethers.parseEther(String(c.quota25)) - ethers.parseEther(String(c.lpSeed));
    floatCap = cfg.tokenQuote ? capNative18 / 10n ** 12n : capNative18;
  }

  console.log(key, "pair", c.pair, "router", c.dexRouter, "agm", c.agm,
    "| fuelFloor", ethers.formatEther(fuelFloorNative), cfg.native,
    "| floatCap", floatCap === null ? "unknown (no quota25/lpSeed)" : fmtQ(floatCap) + " " + cfg.native,
    "| floatUsed", fmtQ(BigInt(cs.floatNative)), "| roundsDone", cs.rounds);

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

    const [balNative, reserves, feeData, agmBal] = await Promise.all([
      rpcRead(key + " balance", () => provider.getBalance(BURNER)),
      rpcRead(key + " reserves", () => pair.getReserves()),
      rpcRead(key + " feeData", () => provider.getFeeData()),
      rpcRead(key + " agmBalance", () => agm.balanceOf(BURNER)),
    ]);
    const nativeReserve = nativeIsToken0 ? reserves[0] : reserves[1];
    const agmReserve = nativeIsToken0 ? reserves[1] : reserves[0];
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
    if (floatCap === null) {
      console.log(key, "PAUSED: registry has no quota25/lpSeed, float cap unknown — refusing to trade blind");
      cs.status = "paused-no-quota";
      return;
    }

    // Trade size: 0.05% of pool native reserve, capped by remaining float
    // allowance and by spendable balance (never spend into the fuel floor).
    let trade = nativeReserve / 2000n; // 0.05%
    const floatUsed = BigInt(cs.floatNative);
    const floatRemaining = floatCap - floatUsed;
    if (floatRemaining <= 0n) {
      console.log(key, "PAUSED float cap reached: used", fmtQ(floatUsed), "cap", fmtQ(floatCap), cfg.native);
      cs.status = "paused-float-cap";
      return;
    }
    if (trade > floatRemaining) trade = floatRemaining;
    if (cfg.tokenQuote) {
      const quoteBal = await rpcRead(key + " quoteBalance", () => quoteToken.balanceOf(BURNER));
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

    // ---- BUY ----
    if (cfg.tokenQuote) {
      const allowance = await rpcRead(key + " quoteAllowance", () => quoteToken.allowance(BURNER, c.dexRouter));
      if (allowance < trade) {
        const rc = await sendTx(provider, key + " quoteApprove", (n) => quoteW.approve(c.dexRouter, trade, { nonce: n, gasLimit: GAS_APPROVE }));
        cs.lastTx = rc.hash; saveState(state);
      }
    }
    const agmBefore = await rpcRead(key + " agmBefore", () => agm.balanceOf(BURNER));
    const buyRc = cfg.tokenQuote
      ? await sendTx(provider, key + " buy", (n) => routerW.swapExactTokensForTokens(trade, buyMinOut, [wrapped, c.agm], BURNER, deadline, { nonce: n, gasLimit: GAS_SWAP }))
      : await sendTx(provider, key + " buy", (n) => routerW.swapExactETHForTokens(buyMinOut, [wrapped, c.agm], BURNER, deadline, { nonce: n, value: trade, gasLimit: GAS_SWAP }));
    cs.lastTx = buyRc.hash;
    const bought = await pollDelta(key + " agmAfterBuy", () => agm.balanceOf(BURNER), agmBefore);
    if (bought <= 0n) throw new Error(key + " buy " + buyRc.hash + " received 0 AGM");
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
      const rc = await sendTx(provider, key + " agmApprove", (n) => agmW.approve(c.dexRouter, sellAmt, { nonce: n, gasLimit: GAS_APPROVE }));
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
