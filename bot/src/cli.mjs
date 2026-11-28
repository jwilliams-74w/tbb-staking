#!/usr/bin/env node
// TBB DLMM Bot — CLI
//   status              : read-only view of pool, position, wallet, next action
//   deposit --execute   : one-sided TBB deposit of DEPOSIT_AMOUNT_TBB (or full wallet balance)
//   harvest --execute   : full remove→claim→re-anchor cycle NOW (ignores thresholds)
//   rebalance --execute : one decision cycle (deposit if none; harvest+re-anchor if triggered)
//   rebalance (no flag) : DRY-RUN the same decision (simulate, send nothing)
//
// --execute overrides the DRY_RUN=1 default. A dry-run that would act only simulates.

const [,, cmd, ...rest] = process.argv;
const execute = rest.includes("--execute");

// must be set BEFORE config.mjs is imported (it reads env at import time)
if (execute) process.env.DRY_RUN = "0";

const { loadWalletKeypair, config } = await import("./config.mjs");
const { getConnection, getPool, snapshot, fmtTBB, fmtSOL } = await import("./lib.mjs");
const { runCycle } = await import("./cycle.mjs");
const {
  claimableFeeSOL, claimableFeeTBB, positionTBB, positionSOL,
  harvestAndReanchor, depositOneSided,
} = await import("./strategy.mjs");

if (!["status", "deposit", "harvest", "sweep", "rebalance"].includes(cmd)) {
  console.log("TBB DLMM bot — commands: status | deposit | harvest | sweep | rebalance  (add --execute to sign/send; default is dry-run/simulate)");
  if (cmd) { console.log(`unknown command: ${cmd}`); process.exitCode = 1; }
  process.exit();
}

const conn = getConnection();
const wallet = loadWalletKeypair();
console.log(`wallet: ${wallet.publicKey.toBase58()}`);
console.log(`pool: ${config.poolAddress} | dryRun=${config.dryRun}`);

const dlmm = await getPool(conn);
const snap = await snapshot(conn, dlmm, wallet.publicKey);

switch (cmd) {
  case "status": {
    console.log(`\nTBB-SOL DLMM pool`);
    console.log(`  bin step ${snap.poolBinStep} (1%/bin) | active bin ${snap.activeBinId} | price ${snap.activeBinPrice.toExponential(4)} SOL/TBB`);
    console.log(`  wallet: ${fmtSOL(snap.solLamports)} SOL | ${fmtTBB(snap.tbbRaw)} TBB`);
    if (snap.position) {
      const p = snap.position;
      console.log(`  position ${p.publicKey.toBase58()}`);
      console.log(`    bins [${p.positionData.lowerBinId}..${p.positionData.upperBinId}] | TBB ${fmtTBB(positionTBB(p))} | SOL side ${fmtSOL(positionSOL(p))}`);
      console.log(`    claimable fees: ${fmtSOL(claimableFeeSOL(p))} SOL + ${fmtTBB(claimableFeeTBB(p))} TBB`);
    } else {
      console.log("  position: NONE (bot deposits once wallet holds DEPOSIT_AMOUNT_TBB)");
    }
    break;
  }

  case "deposit": {
    const amount = snap.tbbRaw >= config.targetDepositTBB
      ? config.targetDepositTBB
      : snap.tbbRaw;
    if (amount <= 0n) { console.log("wallet has no TBB — fund it first"); break; }
    await depositOneSided(conn, dlmm, wallet, amount);
    break;
  }

  case "harvest": {
    if (!snap.position) { console.log("no position to harvest"); break; }
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    break;
  }

  case "sweep": {
    const { sweepSOL } = await import("./strategy.mjs");
    // manual sweep bypasses the 1-SOL accumulation threshold (still keeps the reserve)
    await sweepSOL(conn, wallet, { force: true });
    break;
  }

  case "rebalance": {
    await runCycle(conn, dlmm, wallet, snap);
    break;
  }
}
