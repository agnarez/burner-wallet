#!/usr/bin/env node
// agm-bridge-relayer.cjs — trusted-relayer driver for AgmBridge (bAGM).
//
// Modes:
//   --test-roundtrip [--amount 1000] [--dry] [--force-new]
//       Lock <amount> AGM on Sepolia -> mint bAGM on Base Sepolia ->
//       burn bAGM on Base Sepolia -> unlock AGM on Sepolia.
//       EXECUTES unless --dry is given. Resumable/replay-safe: progress is
//       checkpointed into registry bridgeTest after every step, rerunning
//       resumes the same roundtrip (hashes re-parsed, isMintProcessed /
//       isUnlockProcessed checked before mint/unlock). A completed roundtrip
//       is refused unless --force-new (previous one is archived to
//       bridgeTestHistory).
//   --relay [--execute] [--from-block N] [--to-block N] [--max N]
//       Scan every registry chain's bridge for Locked/Burned events whose
//       destination is another registry chain, and report (default, dry-run)
//       or perform (--execute) the matching mintWrapped/unlock.
//       Default scan window: last 10000 blocks per chain.
//
// Every state-changing call is simulated with staticCall first; nonces are
// fetched fresh (pending) per tx; receipts are awaited; a broadcast tx is
// never resent blindly. Event nonces are parsed exactly from receipts
// (address + event name + all fields validated) — the event nonce, not the
// staticCall prediction, is authoritative.
//
// Burner key loaded exactly like tokens/script/deploy-agm.cjs loadKey();
// never logged. --dry / dry-run --relay do not load the key at all.
// Registry is re-read before every write and only bridgeTest is merged in,
// so a concurrent deploy-agm.cjs run adding chains is never clobbered.
"use strict";
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const TOKENS = path.resolve(__dirname, "..");
const REGISTRY = path.join(TOKENS, "deployments", "agm-registry.json");
const BURNER = "0x6F311641923246e7f4fE2F1F679c75f4DE107621";
const FROM_KEY = "sepolia";
const TO_KEY = "base-sepolia";

// Same RPC map as sniper/agm-sniper.cjs / deploy-agm.cjs.
const CHAINS = {
  "sepolia":           { id: 11155111, rpc: "https://ethereum-sepolia-rpc.publicnode.com" },
  "base-sepolia":      { id: 84532,    rpc: "https://sepolia.base.org" },
  "arc-testnet":       { id: 5042002,  rpc: "https://arc-testnet-rpc.publicnode.com" },
  "robinhood-testnet": { id: 46630,    rpc: "https://rpc.testnet.chain.robinhood.com" },
  "litvm-testnet":     { id: 4441,     rpc: "https://rpc.testnet.liteforge.zeeve.net/" },
  "dogeos-testnet":    { id: 6281971,  rpc: "https://rpc.testnet.dogeos.com/" },
  "giwa-sepolia":      { id: 91342,    rpc: "https://sepolia-rpc.giwa.io" },
};
const CHAIN_ID_TO_KEY = Object.fromEntries(Object.entries(CHAINS).map(([k, v]) => [v.id, k]));

const BRIDGE_ABI = [
  "function agmToken() view returns (address)",
  "function relayer() view returns (address)",
  "function paused() view returns (bool)",
  "function totalLocked() view returns (uint256)",
  "function lockNonce() view returns (uint256)",
  "function burnNonce() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function isMintProcessed(uint256 srcChainId, uint256 nonce) view returns (bool)",
  "function isUnlockProcessed(uint256 srcChainId, uint256 nonce) view returns (bool)",
  "function lock(address token, uint256 amount, uint256 destChainId, address recipient) returns (uint256 nonce)",
  "function mintWrapped(uint256 srcChainId, uint256 nonce, address recipient, uint256 amount)",
  "function burnToUnlock(uint256 amount, uint256 destChainId, address recipient) returns (uint256 nonce)",
  "function unlock(uint256 srcChainId, uint256 nonce, address recipient, uint256 amount)",
  "event Locked(address indexed sender, address indexed token, uint256 indexed destChainId, address recipient, uint256 amount, uint256 nonce)",
  "event MintedWrapped(uint256 indexed srcChainId, uint256 indexed nonce, address indexed recipient, uint256 amount)",
  "event Burned(address indexed sender, uint256 indexed destChainId, address indexed recipient, uint256 amount, uint256 nonce)",
  "event Unlocked(uint256 indexed srcChainId, uint256 indexed nonce, address indexed recipient, uint256 amount)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];
const bridgeIface = new ethers.Interface(BRIDGE_ABI);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const lc = (a) => String(a || "").toLowerCase();

class RateLimited extends Error {}
function is429(e) {
  if (!e) return false;
  if (e.status === 429 || e.code === 429) return true;
  const msg = [e.message, e.shortMessage, e.info && e.info.responseStatus].filter(Boolean).join(" ");
  return /\b429\b|rate.?limit|too many requests/i.test(msg);
}
async function rpcRead(label, fn) {
  let delay = 1000;
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (is429(e)) throw new RateLimited(label + ": RPC 429 rate-limited");
      if (attempt >= 3) throw e;
      console.log("  rpc retry", label, "attempt", attempt, "in", delay, "ms:", (e.shortMessage || e.message || e));
      await sleep(delay + Math.floor(Math.random() * 250));
      delay *= 2;
    }
  }
}

// Same key loading as tokens/script/deploy-agm.cjs loadKey(). Never logged.
function loadKey() {
  const p = path.join(process.env.HOME, "workspace/user/files/burner_wallet_backup__JSON__0_mnno.json");
  return JSON.parse(fs.readFileSync(p, "utf8")).chains.ethereum_evm.privateKey;
}
function loadRegistry() { return JSON.parse(fs.readFileSync(REGISTRY, "utf8")); }
// Merge only bridgeTest(/History) into a freshly-read registry.
function saveBridgeTest(bridgeTest, archivePrevious) {
  const reg = loadRegistry();
  if (archivePrevious && reg.bridgeTest) {
    reg.bridgeTestHistory = reg.bridgeTestHistory || [];
    reg.bridgeTestHistory.push(reg.bridgeTest);
  }
  reg.bridgeTest = bridgeTest;
  const tmp = REGISTRY + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2) + "\n");
  fs.renameSync(tmp, REGISTRY);
}

function parseArgs(argv) {
  const args = { mode: null, dry: false, execute: false, forceNew: false, amount: "1000", fromBlock: null, toBlock: null, max: 20 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--test-roundtrip") args.mode = "test-roundtrip";
    else if (a === "--relay") args.mode = "relay";
    else if (a === "--dry") args.dry = true;
    else if (a === "--execute") args.execute = true;
    else if (a === "--force-new") args.forceNew = true;
    else if (a === "--amount") args.amount = argv[++i];
    else if (a === "--from-block") args.fromBlock = Number(argv[++i]);
    else if (a === "--to-block") args.toBlock = Number(argv[++i]);
    else if (a === "--max") args.max = Number(argv[++i]);
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error("unknown arg: " + a);
  }
  if (!args.help && !args.mode) throw new Error("pick a mode: --test-roundtrip or --relay (see --help)");
  if (!(Number(args.amount) > 0)) throw new Error("--amount must be > 0");
  if (!Number.isInteger(args.max) || args.max < 1) throw new Error("--max must be a positive integer");
  return args;
}

// Connect one registry chain; returns null (with a log line) if the chain is
// not deployed far enough yet. signer only when withSigner (live mode).
async function connect(key, reg, withSigner) {
  const cfg = CHAINS[key];
  const c = (reg.chains || {})[key];
  if (!c || !c.bridge || !c.agm) {
    console.log(key, "SKIP not in registry / no bridge+agm yet");
    return null;
  }
  const provider = new ethers.JsonRpcProvider(cfg.rpc);
  const net = await rpcRead(key + " network", () => provider.getNetwork());
  if (Number(net.chainId) !== cfg.id) throw new Error(key + " chainId mismatch: rpc=" + net.chainId + " expected=" + cfg.id);
  let signer = null;
  if (withSigner) {
    signer = new ethers.Wallet(loadKey(), provider);
    if (lc(await signer.getAddress()) !== lc(BURNER)) throw new Error("signer != burner");
  }
  const runner = signer || provider;
  return {
    key, cfg, reg: c, provider, signer,
    bridge: new ethers.Contract(c.bridge, BRIDGE_ABI, runner),
    bridgeRead: new ethers.Contract(c.bridge, BRIDGE_ABI, provider),
    agm: new ethers.Contract(c.agm, ERC20_ABI, runner),
    agmRead: new ethers.Contract(c.agm, ERC20_ABI, provider),
  };
}

// Send one tx: staticCall simulation first (where the caller provides it),
// fresh pending nonce, await receipt, never resend.
async function sendTx(conn, label, simulate, fn) {
  if (simulate) {
    try { await simulate(); }
    catch (e) { throw new Error(label + " staticCall simulation reverted, NOT sent: " + (e.shortMessage || e.message || e)); }
    console.log(" ", label, "staticCall simulation ok");
  }
  const nonce = await rpcRead(label + " nonce", () => conn.provider.getTransactionCount(BURNER, "pending"));
  let tx;
  try { tx = await fn(nonce); }
  catch (e) {
    if (is429(e)) throw new RateLimited(label + ": RPC 429 on send (nonce " + nonce + " NOT resent)");
    const hash = e.transactionHash || e.hash;
    throw new Error(label + " send failed (nonce " + nonce + (hash ? ", hash " + hash : ", no hash") +
      ") — not resent: " + (e.shortMessage || e.message || e));
  }
  console.log(" ", label, "tx", tx.hash, "nonce", nonce);
  let receipt = null;
  try { receipt = await tx.wait(); }
  catch (e) {
    for (let i = 0; i < 10 && !receipt; i++) {
      await sleep(3000);
      receipt = await conn.provider.getTransactionReceipt(tx.hash).catch(() => null);
    }
    if (!receipt) throw new Error(label + " tx " + tx.hash + " broadcast but receipt unknown — not resent, check manually");
  }
  if (!receipt || receipt.status !== 1) throw new Error(label + " tx " + tx.hash + " reverted");
  return receipt;
}

// Parse exactly one named event from a receipt, emitted by the bridge itself.
function parseBridgeEvent(receipt, bridgeAddr, eventName) {
  const found = [];
  for (const log of receipt.logs) {
    if (lc(log.address) !== lc(bridgeAddr)) continue;
    let parsed = null;
    try { parsed = bridgeIface.parseLog(log); } catch { continue; }
    if (parsed && parsed.name === eventName) found.push(parsed);
  }
  if (found.length !== 1)
    throw new Error("expected exactly 1 " + eventName + " event from bridge " + bridgeAddr +
      " in tx " + receipt.hash + ", found " + found.length);
  return found[0].args;
}
function expectEq(label, got, want) {
  if (String(got).toLowerCase() !== String(want).toLowerCase())
    throw new Error(label + " mismatch: event=" + got + " expected=" + want);
}

// ---------------------------------------------------------------- test mode
async function testRoundtrip(args) {
  const amount = ethers.parseEther(String(args.amount));
  const reg = loadRegistry();
  const existing = reg.bridgeTest || null;
  if (existing && existing.status === "completed" && !args.forceNew && !args.dry)
    throw new Error("registry bridgeTest already completed (" + (existing.completedAt || "?") +
      "); pass --force-new to run another roundtrip");
  const resume = existing && existing.status !== "completed" && !args.forceNew ? existing : null;
  if (resume && BigInt(resume.amountWei) !== amount)
    throw new Error("resuming bridgeTest with amount " + resume.amount + " AGM; --amount " + args.amount +
      " differs — rerun with the original amount or --force-new");

  const from = await connect(FROM_KEY, reg, !args.dry);
  const to = await connect(TO_KEY, reg, !args.dry);
  if (!from || !to) throw new Error("both " + FROM_KEY + " and " + TO_KEY + " need agm+bridge in the registry first");

  // Preflight reads on both bridges.
  for (const conn of [from, to]) {
    const [relayer, paused, agmToken] = await Promise.all([
      rpcRead(conn.key + " relayer", () => conn.bridgeRead.relayer()),
      rpcRead(conn.key + " paused", () => conn.bridgeRead.paused()),
      rpcRead(conn.key + " agmToken", () => conn.bridgeRead.agmToken()),
    ]);
    console.log(conn.key, "bridge", conn.reg.bridge, "relayer", relayer, "paused", paused, "agmToken", agmToken);
    if (lc(relayer) !== lc(BURNER)) throw new Error(conn.key + " bridge relayer != burner");
    if (paused) throw new Error(conn.key + " bridge is paused");
    if (lc(agmToken) !== lc(conn.reg.agm)) throw new Error(conn.key + " bridge agmToken != registry agm");
  }
  const [fromAgmBal, toBagmBal, fromTotalLocked, allowance] = await Promise.all([
    rpcRead("sepolia agm balance", () => from.agmRead.balanceOf(BURNER)),
    rpcRead("base bAGM balance", () => to.bridgeRead.balanceOf(BURNER)),
    rpcRead("sepolia totalLocked", () => from.bridgeRead.totalLocked()),
    rpcRead("sepolia allowance", () => from.agmRead.allowance(BURNER, from.reg.bridge)),
  ]);
  console.log("burner Sepolia AGM", ethers.formatEther(fromAgmBal),
    "| Base bAGM", ethers.formatEther(toBagmBal),
    "| Sepolia totalLocked", ethers.formatEther(fromTotalLocked),
    "| AGM allowance to bridge", ethers.formatEther(allowance),
    "| roundtrip amount", ethers.formatEther(amount), "AGM");

  if (args.dry) {
    if (!resume && fromAgmBal < amount) console.log("DRY WARNING: Sepolia AGM balance < amount, lock would revert");
    if (allowance < amount) console.log("DRY plan: approve bridge for", ethers.formatEther(amount), "AGM first");
    else {
      const predicted = await rpcRead("lock staticCall", () =>
        from.bridgeRead.lock.staticCall(from.reg.agm, amount, to.cfg.id, BURNER, { from: BURNER }));
      console.log("DRY lock staticCall ok, predicted lock nonce", predicted.toString());
    }
    console.log("DRY plan: lock", ethers.formatEther(amount), "AGM Sepolia -> mintWrapped bAGM Base Sepolia",
      "-> burnToUnlock Base Sepolia -> unlock AGM Sepolia. No tx sent.");
    return;
  }

  const bt = resume || {
    amount: ethers.formatEther(amount), amountWei: amount.toString(),
    fromChain: FROM_KEY, toChain: TO_KEY, fromChainId: from.cfg.id, toChainId: to.cfg.id,
    recipient: BURNER, lockNonce: null, burnNonce: null, hashes: {},
    status: "in-progress", startedAt: nowIso(), updatedAt: nowIso(), completedAt: null,
  };
  const archive = !resume && !!existing; // --force-new over an old record
  const checkpoint = () => { bt.updatedAt = nowIso(); saveBridgeTest(bt, archive && !checkpoint.done); checkpoint.done = true; };
  if (resume) console.log("resuming bridgeTest from", bt.startedAt, "hashes so far:", JSON.stringify(bt.hashes));
  checkpoint();

  // 1) LOCK on Sepolia (skip if a previous run already locked).
  if (bt.hashes.lock) {
    const rc = await rpcRead("lock receipt", () => from.provider.getTransactionReceipt(bt.hashes.lock));
    if (!rc || rc.status !== 1) throw new Error("recorded lock tx " + bt.hashes.lock + " not successful on-chain");
    const ev = parseBridgeEvent(rc, from.reg.bridge, "Locked");
    expectEq("Locked.sender", ev.sender, BURNER);
    expectEq("Locked.token", ev.token, from.reg.agm);
    expectEq("Locked.destChainId", ev.destChainId, to.cfg.id);
    expectEq("Locked.recipient", ev.recipient, BURNER);
    expectEq("Locked.amount", ev.amount, amount);
    bt.lockNonce = ev.nonce.toString();
    console.log("1) lock already done", bt.hashes.lock, "lockNonce", bt.lockNonce);
  } else {
    if (fromAgmBal < amount) throw new Error("Sepolia AGM balance " + ethers.formatEther(fromAgmBal) + " < amount " + ethers.formatEther(amount));
    if (allowance < amount) {
      const rc = await sendTx(from, "approve",
        () => from.agm.approve.staticCall(from.reg.bridge, amount),
        (n) => from.agm.approve(from.reg.bridge, amount, { nonce: n }));
      bt.hashes.approve = rc.hash; checkpoint();
    }
    let predicted = null;
    const rc = await sendTx(from, "lock",
      async () => { predicted = await from.bridge.lock.staticCall(from.reg.agm, amount, to.cfg.id, BURNER); },
      (n) => from.bridge.lock(from.reg.agm, amount, to.cfg.id, BURNER, { nonce: n }));
    const ev = parseBridgeEvent(rc, from.reg.bridge, "Locked");
    expectEq("Locked.sender", ev.sender, BURNER);
    expectEq("Locked.token", ev.token, from.reg.agm);
    expectEq("Locked.destChainId", ev.destChainId, to.cfg.id);
    expectEq("Locked.recipient", ev.recipient, BURNER);
    expectEq("Locked.amount", ev.amount, amount);
    bt.lockNonce = ev.nonce.toString(); // event nonce is authoritative
    if (predicted !== null && predicted !== ev.nonce)
      console.log("  note: staticCall predicted nonce", predicted.toString(), "event nonce", bt.lockNonce, "(using event)");
    bt.hashes.lock = rc.hash; checkpoint();
    console.log("1) locked", ethers.formatEther(amount), "AGM, lockNonce", bt.lockNonce, rc.hash);
  }
  const lockNonce = BigInt(bt.lockNonce);

  // 2) MINT bAGM on Base Sepolia (replay-safe).
  if (await rpcRead("isMintProcessed", () => to.bridgeRead.isMintProcessed(from.cfg.id, lockNonce))) {
    console.log("2) mint already processed for (src", from.cfg.id, "nonce", bt.lockNonce + "), skipping");
    bt.hashes.mint = bt.hashes.mint || "already-processed";
  } else {
    const rc = await sendTx(to, "mintWrapped",
      () => to.bridge.mintWrapped.staticCall(from.cfg.id, lockNonce, BURNER, amount),
      (n) => to.bridge.mintWrapped(from.cfg.id, lockNonce, BURNER, amount, { nonce: n }));
    const ev = parseBridgeEvent(rc, to.reg.bridge, "MintedWrapped");
    expectEq("MintedWrapped.srcChainId", ev.srcChainId, from.cfg.id);
    expectEq("MintedWrapped.nonce", ev.nonce, lockNonce);
    expectEq("MintedWrapped.recipient", ev.recipient, BURNER);
    expectEq("MintedWrapped.amount", ev.amount, amount);
    bt.hashes.mint = rc.hash; checkpoint();
    console.log("2) minted", ethers.formatEther(amount), "bAGM on Base Sepolia", rc.hash);
  }

  // 3) BURN bAGM on Base Sepolia (skip if previous run already burned).
  if (bt.hashes.burn) {
    const rc = await rpcRead("burn receipt", () => to.provider.getTransactionReceipt(bt.hashes.burn));
    if (!rc || rc.status !== 1) throw new Error("recorded burn tx " + bt.hashes.burn + " not successful on-chain");
    const ev = parseBridgeEvent(rc, to.reg.bridge, "Burned");
    expectEq("Burned.sender", ev.sender, BURNER);
    expectEq("Burned.destChainId", ev.destChainId, from.cfg.id);
    expectEq("Burned.recipient", ev.recipient, BURNER);
    expectEq("Burned.amount", ev.amount, amount);
    bt.burnNonce = ev.nonce.toString();
    console.log("3) burn already done", bt.hashes.burn, "burnNonce", bt.burnNonce);
  } else {
    const bagmBal = await rpcRead("base bAGM balance", () => to.bridgeRead.balanceOf(BURNER));
    if (bagmBal < amount) throw new Error("Base bAGM balance " + ethers.formatEther(bagmBal) + " < amount " + ethers.formatEther(amount));
    let predicted = null;
    const rc = await sendTx(to, "burnToUnlock",
      async () => { predicted = await to.bridge.burnToUnlock.staticCall(amount, from.cfg.id, BURNER); },
      (n) => to.bridge.burnToUnlock(amount, from.cfg.id, BURNER, { nonce: n }));
    const ev = parseBridgeEvent(rc, to.reg.bridge, "Burned");
    expectEq("Burned.sender", ev.sender, BURNER);
    expectEq("Burned.destChainId", ev.destChainId, from.cfg.id);
    expectEq("Burned.recipient", ev.recipient, BURNER);
    expectEq("Burned.amount", ev.amount, amount);
    bt.burnNonce = ev.nonce.toString();
    if (predicted !== null && predicted !== ev.nonce)
      console.log("  note: staticCall predicted nonce", predicted.toString(), "event nonce", bt.burnNonce, "(using event)");
    bt.hashes.burn = rc.hash; checkpoint();
    console.log("3) burned", ethers.formatEther(amount), "bAGM, burnNonce", bt.burnNonce, rc.hash);
  }
  const burnNonce = BigInt(bt.burnNonce);

  // 4) UNLOCK AGM on Sepolia (replay-safe).
  if (await rpcRead("isUnlockProcessed", () => from.bridgeRead.isUnlockProcessed(to.cfg.id, burnNonce))) {
    console.log("4) unlock already processed for (src", to.cfg.id, "nonce", bt.burnNonce + "), skipping");
    bt.hashes.unlock = bt.hashes.unlock || "already-processed";
  } else {
    const rc = await sendTx(from, "unlock",
      () => from.bridge.unlock.staticCall(to.cfg.id, burnNonce, BURNER, amount),
      (n) => from.bridge.unlock(to.cfg.id, burnNonce, BURNER, amount, { nonce: n }));
    const ev = parseBridgeEvent(rc, from.reg.bridge, "Unlocked");
    expectEq("Unlocked.srcChainId", ev.srcChainId, to.cfg.id);
    expectEq("Unlocked.nonce", ev.nonce, burnNonce);
    expectEq("Unlocked.recipient", ev.recipient, BURNER);
    expectEq("Unlocked.amount", ev.amount, amount);
    bt.hashes.unlock = rc.hash; checkpoint();
    console.log("4) unlocked", ethers.formatEther(amount), "AGM on Sepolia", rc.hash);
  }

  bt.status = "completed";
  bt.completedAt = nowIso();
  checkpoint();
  console.log("bridgeTest COMPLETED", JSON.stringify(bt, null, 2));
}

// ---------------------------------------------------------------- relay mode
async function queryEvents(conn, eventName, fromBlock, toBlock) {
  const filter = conn.bridgeRead.filters[eventName]();
  const out = [];
  const CHUNK = 2000;
  for (let start = fromBlock; start <= toBlock; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, toBlock);
    const logs = await rpcRead(conn.key + " " + eventName + " " + start + "-" + end,
      () => conn.bridgeRead.queryFilter(filter, start, end));
    out.push(...logs);
  }
  return out;
}

async function relay(args) {
  const execute = args.execute && !args.dry;
  console.log("relay scan", execute ? "EXECUTE" : "DRY-RUN (default; pass --execute to send)", nowIso());
  const reg = loadRegistry();
  const conns = {};
  for (const key of Object.keys(CHAINS)) {
    try { conns[key] = await connect(key, reg, execute); }
    catch (e) { console.error(key, "connect error:", e.shortMessage || e.message || e); conns[key] = null; }
  }

  const pending = [];
  for (const key of Object.keys(CHAINS)) {
    const conn = conns[key];
    if (!conn) continue;
    try {
      const latest = await rpcRead(key + " blockNumber", () => conn.provider.getBlockNumber());
      const fromBlock = args.fromBlock ?? Math.max(0, latest - 10000);
      const toBlock = args.toBlock ?? latest;
      console.log(key, "scanning blocks", fromBlock, "-", toBlock, "bridge", conn.reg.bridge);
      for (const [eventName, kind] of [["Locked", "mint"], ["Burned", "unlock"]]) {
        const logs = await queryEvents(conn, eventName, fromBlock, toBlock);
        for (const log of logs) {
          const destChainId = Number(log.args.destChainId);
          const destKey = CHAIN_ID_TO_KEY[destChainId];
          const item = {
            kind, srcKey: key, srcChainId: conn.cfg.id, destKey: destKey || null, destChainId,
            nonce: log.args.nonce, recipient: log.args.recipient, amount: log.args.amount,
            srcTx: log.transactionHash, blockNumber: log.blockNumber,
          };
          if (!destKey || !conns[destKey]) {
            console.log("  UNROUTABLE", eventName, "nonce", item.nonce.toString(), "-> destChainId", destChainId,
              "(no deployed bridge in registry) tx", item.srcTx);
            continue;
          }
          const dest = conns[destKey];
          const processed = kind === "mint"
            ? await rpcRead(destKey + " isMintProcessed", () => dest.bridgeRead.isMintProcessed(item.srcChainId, item.nonce))
            : await rpcRead(destKey + " isUnlockProcessed", () => dest.bridgeRead.isUnlockProcessed(item.srcChainId, item.nonce));
          console.log(" ", processed ? "done   " : "PENDING", eventName, key, "nonce", item.nonce.toString(),
            "->", destKey, ethers.formatEther(item.amount), "to", item.recipient, "srcTx", item.srcTx);
          if (!processed) pending.push(item);
        }
      }
    } catch (e) {
      // 429 stops this chain's scan; other chains may continue.
      console.error(key, e instanceof RateLimited ? "RATE-LIMITED:" : "scan ERROR:", e.shortMessage || e.message || e);
    }
  }

  console.log("pending relay actions:", pending.length);
  if (!execute) {
    for (const p of pending.slice(0, args.max))
      console.log("  would", p.kind === "mint" ? "mintWrapped" : "unlock", "on", p.destKey,
        "(srcChainId", p.srcChainId, "nonce", p.nonce.toString() + ")", ethers.formatEther(p.amount), "to", p.recipient);
    if (pending.length > args.max) console.log("  …and", pending.length - args.max, "more (raise --max)");
    return;
  }

  let done = 0;
  for (const p of pending) {
    if (done >= args.max) { console.log("reached --max", args.max, "stopping"); break; }
    const dest = conns[p.destKey];
    // Re-check replay guard immediately before sending.
    const processed = p.kind === "mint"
      ? await rpcRead(p.destKey + " isMintProcessed", () => dest.bridgeRead.isMintProcessed(p.srcChainId, p.nonce))
      : await rpcRead(p.destKey + " isUnlockProcessed", () => dest.bridgeRead.isUnlockProcessed(p.srcChainId, p.nonce));
    if (processed) { console.log("skip already processed", p.kind, p.destKey, "nonce", p.nonce.toString()); continue; }
    if (p.kind === "mint") {
      const rc = await sendTx(dest, p.destKey + " mintWrapped",
        () => dest.bridge.mintWrapped.staticCall(p.srcChainId, p.nonce, p.recipient, p.amount),
        (n) => dest.bridge.mintWrapped(p.srcChainId, p.nonce, p.recipient, p.amount, { nonce: n }));
      const ev = parseBridgeEvent(rc, dest.reg.bridge, "MintedWrapped");
      expectEq("MintedWrapped.nonce", ev.nonce, p.nonce);
      expectEq("MintedWrapped.recipient", ev.recipient, p.recipient);
      expectEq("MintedWrapped.amount", ev.amount, p.amount);
      console.log("  minted on", p.destKey, rc.hash);
    } else {
      const rc = await sendTx(dest, p.destKey + " unlock",
        () => dest.bridge.unlock.staticCall(p.srcChainId, p.nonce, p.recipient, p.amount),
        (n) => dest.bridge.unlock(p.srcChainId, p.nonce, p.recipient, p.amount, { nonce: n }));
      const ev = parseBridgeEvent(rc, dest.reg.bridge, "Unlocked");
      expectEq("Unlocked.nonce", ev.nonce, p.nonce);
      expectEq("Unlocked.recipient", ev.recipient, p.recipient);
      expectEq("Unlocked.amount", ev.amount, p.amount);
      console.log("  unlocked on", p.destKey, rc.hash);
    }
    done++;
  }
  console.log("relay executed", done, "action(s)");
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log([
      "Usage:",
      "  node tokens/script/agm-bridge-relayer.cjs --test-roundtrip [--amount 1000] [--dry] [--force-new]",
      "  node tokens/script/agm-bridge-relayer.cjs --relay [--execute] [--from-block N] [--to-block N] [--max N]",
      "",
      "--test-roundtrip EXECUTES unless --dry. --relay is dry-run unless --execute.",
    ].join("\n"));
    return;
  }
  if (args.mode === "test-roundtrip") await testRoundtrip(args);
  else await relay(args);
}

main().catch((e) => { console.error("FATAL", e.shortMessage || e.message || e); process.exit(1); });
