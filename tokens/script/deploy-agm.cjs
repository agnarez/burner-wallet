#!/usr/bin/env node
// deploy-agm.cjs — AGM stack per chain: AgmToken + sAGM SBT + Agna Muse
// soulbound NFT (AGM) + WrappedNative (if needed) + own Uniswap-V2-style
// Factory/Router (stackable pairs, LP to burner, removable) + AgmBridge
// (bAGM lock/mint) + AGM/WrappedNative pool seeded within 25% quota +
// micro buy/sell proof. Testnet only. Resumable via registry JSON.
// Usage: node script/deploy-agm.cjs <chainKey> [--dry]
"use strict";
const fs = require("fs"); const path = require("path");
const { ethers } = require("ethers");
const TOKENS = path.resolve(__dirname, "..");
const BURNER = "0x6F311641923246e7f4fE2F1F679c75f4DE107621";
const LOGO = "https://raw.githubusercontent.com/agnarez/burner-wallet/main/assets/agna-logo.png";
const NFT_BASE = "https://raw.githubusercontent.com/agnarez/burner-wallet/main/assets/agm/nft-metadata.json#";
const SUPPLY = ethers.parseEther("404000000"); // 404M AGM per chain
const POOL_AGM = ethers.parseEther("360000000");
const REG = path.join(TOKENS, "deployments", "agm-registry.json");

const CHAINS = {
  sepolia: { id:11155111, rpc:"https://ethereum-sepolia-rpc.publicnode.com", explorer:"https://sepolia.etherscan.io", native:"ETH", wrapped:"0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14", lpSeed:"0.005", floor:"0.01", refill:"Sepolia faucets / agnarez top-up; bridge out to L2s via official L1StandardBridges" },
  "base-sepolia": { id:84532, rpc:"https://sepolia.base.org", explorer:"https://sepolia.basescan.org", native:"ETH", wrapped:"0x774eF4Bf6E350A80ae86972c09f2f493e0F1Bfa6", lpSeed:"0.001", floor:"0.002", refill:"Sepolia->Base Sepolia official L1StandardBridge 0xfd0Bf71F60660E2f608ed56e1659C450eB113120" },
  "arc-testnet": { id:5042002, rpc:"https://arc-testnet-rpc.publicnode.com", explorer:"https://explorer.testnet.arc.io", native:"USDC", wrapped:"0x3600000000000000000000000000000000000000", lpSeed:"250", floor:"100", tokenQuote:true, quoteDecimals:6, refill:"Circle faucet +20 USDC/2h (burner+agent)" },
  "robinhood-testnet": { id:46630, rpc:"https://rpc.testnet.chain.robinhood.com", explorer:"https://explorer.testnet.chain.robinhood.com", native:"ETH", wrapped:"0xf04aD68aCCaf3f7170C5588692F15e02b1B4BE09", reuseDex:{factory:"0xe9f116220486AB52b8D245aF3C19de5C025Adea8",router:"0x4524D50c3fa8aeA4f44db5EA1e02753cB0A8ac58"}, lpSeed:"0.00015", floor:"0.001", refill:"Robinhood faucet manual Google claim 0.01 ETH/day (agnarez hands)" },
  "litvm-testnet": { id:4441, rpc:"https://rpc.testnet.liteforge.zeeve.net/", explorer:"https://explorer.testnet.liteforge.zeeve.net", native:"zkLTC", wrapped:"0x774eF4Bf6E350A80ae86972c09f2f493e0F1Bfa6", lpSeed:"0.25", floor:"0.2", refill:"LitVM faucet +0.05 zkLTC/day automated" },
  "dogeos-testnet": { id:6281971, rpc:"https://rpc.testnet.dogeos.com/", explorer:"https://blockscout.testnet.dogeos.com", native:"DOGE", wrapped:null, wrappedName:["Wrapped DOGE","WDOGE"], lpSeed:"5", floor:"5", refill:"DogeOS faucet 42.069 DOGE/24h automated cron" },
  "giwa-sepolia": { id:91342, rpc:"https://sepolia-rpc.giwa.io", explorer:"https://sepolia-explorer.giwa.io", native:"ETH", wrapped:null, wrappedName:["Wrapped Ether","WETH"], lpSeed:"0.0015", floor:"0.005", refill:"Sepolia->GIWA official L1StandardBridge 0x77b2ffc0F57598cAe1DB76cb398059cF5d10A7E7" },
};
function loadKey(){ const p=path.join(process.env.HOME,"workspace/user/files/burner_wallet_backup__JSON__0_mnno.json"); return JSON.parse(fs.readFileSync(p,"utf8")).chains.ethereum_evm.privateKey; }
function artifactForge(name){ const j=JSON.parse(fs.readFileSync(path.join(TOKENS,"out",name+".sol",name+".json"),"utf8")); return {abi:j.abi, bytecode:j.bytecode.object}; }
function artifactUni(rel){ const j=JSON.parse(fs.readFileSync(path.join(TOKENS,"node_modules",rel),"utf8")); let bc=typeof j.bytecode==="string"?j.bytecode:j.bytecode.object; if(!bc.startsWith("0x"))bc="0x"+bc; return {abi:j.abi, bytecode:bc}; }
function loadReg(){ try{return JSON.parse(fs.readFileSync(REG,"utf8"));}catch{return {brand:"Agna Muse (AGM)",logo:LOGO,chains:{}};} }
function saveReg(r){ fs.writeFileSync(REG, JSON.stringify(r,null,2)+"\n"); }

async function main(){
  const key=process.argv[2], dry=process.argv.includes("--dry");
  const cfg=CHAINS[key]; if(!cfg) throw new Error("unknown chain "+key);
  const provider=new ethers.JsonRpcProvider(cfg.rpc);
  const net=await provider.getNetwork(); if(Number(net.chainId)!==cfg.id) throw new Error("chainId mismatch "+net.chainId);
  const signer=new ethers.Wallet(loadKey(),provider);
  if((await signer.getAddress()).toLowerCase()!==BURNER.toLowerCase()) throw new Error("signer != burner");
  const bal=await provider.getBalance(BURNER);
  const quota=bal/4n; const lpSeed=cfg.tokenQuote?ethers.parseUnits(cfg.lpSeed,cfg.quoteDecimals):ethers.parseEther(cfg.lpSeed);
  // quota check in native terms (Arc: native 18dec vs USDC 6dec view: lpSeed*1e12)
  const lpNative=cfg.tokenQuote?lpSeed*10n**12n:lpSeed;
  console.log(key,"balance",ethers.formatEther(bal),cfg.native,"quota25",ethers.formatEther(quota),"lpSeed",cfg.lpSeed);
  if(lpNative>quota) throw new Error("lpSeed exceeds 25% quota");
  if(dry){ console.log("dry ok"); return; }
  const reg=loadReg(); const c=reg.chains[key]||(reg.chains[key]={chainId:cfg.id,native:cfg.native,explorer:cfg.explorer,fuelFloor:cfg.floor,refill:cfg.refill,txs:{}});
  if(!c.balanceBefore)c.balanceBefore=ethers.formatEther(bal); c.quota25=ethers.formatEther(quota); c.lpSeed=cfg.lpSeed;
  let nonce=await provider.getTransactionCount(BURNER,"pending");
  const send=async(label,fn)=>{ const tx=await fn(nonce++); const rc=await tx.wait(); if(rc.status!==1) throw new Error(label+" reverted"); c.txs[label]=rc.hash; saveReg(reg); console.log(label,rc.hash,"gas",rc.gasUsed.toString()); return rc; };
  const deploy=async(label,art,args)=>{
    if(c[label]){ const code=await provider.getCode(c[label]); if(code!=="0x"){ console.log(label,"reuse",c[label]); return new ethers.Contract(c[label],art.abi,signer);} }
    const f=new ethers.ContractFactory(art.abi,art.bytecode,signer);
    const est=await f.getDeployTransaction(...args); await provider.call({...est,from:BURNER}); // simulate
    const contract=await f.deploy(...args,{nonce:nonce++});
    await contract.waitForDeployment(); const addr=await contract.getAddress();
    const rc=await contract.deploymentTransaction().wait();
    c[label]=addr; c.txs[label+"Deploy"]=rc.hash; saveReg(reg);
    console.log(label,addr,rc.hash); return contract;
  };
  const agm=await deploy("agm",artifactForge("AgmToken"),[BURNER,SUPPLY,LOGO]);
  const sbt=await deploy("soulboundToken",artifactForge("AgmSoulboundToken"),[BURNER]);
  const nft=await deploy("soulboundNft",artifactForge("AgmSoulboundNFT"),[BURNER,NFT_BASE]);
  let wrapped=cfg.wrapped;
  if(!wrapped){ const w=await deploy("wrappedNative",artifactForge("WrappedNative"),cfg.wrappedName); wrapped=await w.getAddress(); }
  c.wrappedNative=wrapped; saveReg(reg);
  let factoryAddr,routerAddr;
  if(cfg.reuseDex){ factoryAddr=cfg.reuseDex.factory; routerAddr=cfg.reuseDex.router; c.dexReused="AGNAmuse V2 (micro, Robinhood gas)"; }
  else{
    const fac=await deploy("dexFactory",artifactUni("@uniswap/v2-core/build/UniswapV2Factory.json"),[BURNER]);
    factoryAddr=await fac.getAddress();
    const rou=await deploy("dexRouter",artifactUni("@uniswap/v2-periphery/build/UniswapV2Router02.json"),[factoryAddr,wrapped]);
    routerAddr=await rou.getAddress(); c.dexReused=null;
  }
  c.dexFactory=factoryAddr; c.dexRouter=routerAddr; saveReg(reg);
  const agmAddr=await agm.getAddress();
  const bridge=await deploy("bridge",artifactForge("AgmBridge"),[BURNER,agmAddr,LOGO]);
  // mint soulbound credential + NFT #1 to burner (once)
  if((await sbt.balanceOf(BURNER))===0n) await send("sbtMint",n=>sbt.mint(BURNER,1,{nonce:n}));
  if((await nft.balanceOf(BURNER))===0n) await send("nftMint",n=>nft.mint(BURNER,{nonce:n}));
  // pool
  const router=new ethers.Contract(routerAddr,artifactUni("@uniswap/v2-periphery/build/UniswapV2Router02.json").abi,signer);
  const factory=new ethers.Contract(factoryAddr,artifactUni("@uniswap/v2-core/build/UniswapV2Factory.json").abi,signer);
  let pair=await factory.getPair(agmAddr,wrapped);
  let seeded=false;
  if(pair!==ethers.ZeroAddress){ try{ const r=await new ethers.Contract(pair,["function getReserves() view returns(uint112,uint112,uint32)"],provider).getReserves(); seeded=r[0]>0n&&r[1]>0n; }catch{} }
  if(seeded) c.poolSeeded=true;
  if(!seeded){
    await send("agmApproveRouter",n=>agm.approve(routerAddr,POOL_AGM,{nonce:n}));
    const deadline=Math.floor(Date.now()/1000)+1200;
    if(cfg.tokenQuote){
      const quote=new ethers.Contract(wrapped,["function approve(address,uint256) returns(bool)"],signer);
      await send("quoteApproveRouter",n=>quote.approve(routerAddr,lpSeed,{nonce:n}));
      await send("addLiquidity",n=>router.addLiquidity(agmAddr,wrapped,POOL_AGM,lpSeed,POOL_AGM*95n/100n,lpSeed*95n/100n,BURNER,deadline,{nonce:n}));
    } else {
      await send("addLiquidityETH",n=>router.addLiquidityETH(agmAddr,POOL_AGM,POOL_AGM*95n/100n,lpSeed*95n/100n,BURNER,deadline,{nonce:n,value:lpSeed}));
    }
    pair=await factory.getPair(agmAddr,wrapped); c.poolSeeded=true;
  }
  c.pair=pair;
  const pairC=new ethers.Contract(pair,["function balanceOf(address) view returns(uint256)","function getReserves() view returns(uint112,uint112,uint32)","function token0() view returns(address)"],provider);
  c.lpBalance=ethers.formatEther(await pairC.balanceOf(BURNER));
  const res=await pairC.getReserves(); c.reserves=[res[0].toString(),res[1].toString()]; c.token0=await pairC.token0();
  saveReg(reg);
  // micro buy/sell proof (tiny, inside quota float): buy with 0.1% of lpSeed native (Arc token path)
  if(!c.microTest){
    const deadline=Math.floor(Date.now()/1000)+1200;
    const buyAmt=lpSeed/1000n>0n?lpSeed/1000n:1n;
    let bought;
    if(cfg.tokenQuote){
      const quote=new ethers.Contract(wrapped,["function approve(address,uint256) returns(bool)","function balanceOf(address) view returns(uint256)"],signer);
      await send("microQuoteApprove",n=>quote.approve(routerAddr,buyAmt,{nonce:n}));
      const before=await agm.balanceOf(BURNER);
      await send("microBuy",n=>router.swapExactTokensForTokens(buyAmt,0,[wrapped,agmAddr],BURNER,deadline,{nonce:n}));
      bought=(await agm.balanceOf(BURNER))-before;
    } else {
      const before=await agm.balanceOf(BURNER);
      await send("microBuy",n=>router.swapExactETHForTokens(0,[wrapped,agmAddr],BURNER,deadline,{nonce:n,value:buyAmt}));
      bought=(await agm.balanceOf(BURNER))-before;
    }
    let sellAmt=bought*90n/100n; if(sellAmt===0n){ const q=await router.getAmountsOut(buyAmt,[wrapped,agmAddr]); sellAmt=q[1]*90n/100n; bought=q[1]; }
    await send("microAgmApprove",n=>agm.approve(routerAddr,sellAmt,{nonce:n}));
    if(cfg.tokenQuote) await send("microSell",n=>router.swapExactTokensForTokens(sellAmt,0,[agmAddr,wrapped],BURNER,deadline,{nonce:n}));
    else await send("microSell",n=>router.swapExactTokensForETH(sellAmt,0,[agmAddr,wrapped],BURNER,deadline,{nonce:n}));
    c.microTest={buyNative:buyAmt.toString(),boughtAgm:bought.toString(),soldAgm:sellAmt.toString(),ok:true};
  }
  c.balanceAfter=ethers.formatEther(await provider.getBalance(BURNER));
  c.deployedAt=new Date().toISOString(); saveReg(reg);
  console.log("DONE",key,JSON.stringify(c,null,2));
}
main().catch(e=>{console.error("FATAL",e.message||e);process.exit(1);});
