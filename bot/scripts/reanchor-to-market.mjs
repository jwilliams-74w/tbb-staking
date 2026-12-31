// One-off: manual re-anchor of the ladder to the Jupiter market price.
// Flow: remove all → refetch-retry canSync (RPC serves stale bitmaps right
// after a remove — same class as the stale wallet-balance bug) → goToABin to
// market → stable wallet read → redeposit at the NEW active bin → sweep.
// Run with REANCHOR_EXECUTE=1 to actually sign/send; default dry-run.
import { loadWalletKeypair, config } from '../src/config.mjs';
import { getConnection, getPool, snapshot } from '../src/lib.mjs';
import {
  fetchJupiterTBBPrice, syncPoolToJupiter, removeAllPositions,
  getWalletTBBStable, depositOneSided, sweepSOL,
} from '../src/strategy.mjs';

const EXECUTE = process.env.REANCHOR_EXECUTE === '1';
if (EXECUTE) process.env.DRY_RUN = '0';

const conn = getConnection();
const wallet = loadWalletKeypair();
const dlmm = await getPool(conn);
await dlmm.refetchStates();
const snap = await snapshot(conn, dlmm, wallet.publicKey);

console.log(`active bin ${dlmm.lbPair.activeId} | positions ${snap.allPositions?.length ?? 0} | dryRun=${config.dryRun}`);

let marketPrice = null;
for (let i = 0; i < 5 && marketPrice == null; i++) {
  marketPrice = await fetchJupiterTBBPrice();
  if (marketPrice == null) await new Promise(r => setTimeout(r, 3000));
}
if (marketPrice == null) throw new Error('jupiter price unavailable');
const marketBin = dlmm.getBinIdFromPrice(Number(dlmm.toPricePerLamport(marketPrice)), false);
console.log(`market price ${marketPrice.toExponential(4)} SOL/TBB → market bin ${marketBin}`);

// 1) remove ALL positions (execute mode only proceeds past a simulated remove)
const removal = await removeAllPositions(conn, dlmm, wallet, snap);
if (!removal.done) { console.log('remove not executed (dry-run) — aborting before sync'); process.exit(0); }

// 2) retry the canSync check with FRESH state — a single read right after the
//    remove can see the pre-remove bitmap (stale RPC) and falsely report blocked
let synced = false;
for (let attempt = 1; attempt <= 6 && !synced; attempt++) {
  await dlmm.refetchStates();
  const can = dlmm.canSyncWithMarketPrice(marketPrice, dlmm.lbPair.activeId);
  console.log(`  canSync attempt ${attempt}: ${can} (active ${dlmm.lbPair.activeId})`);
  if (can) {
    const res = await syncPoolToJupiter(conn, dlmm, wallet, marketPrice);
    console.log(`  sync result: ${res}`);
    synced = res === true;
    if (res !== true && res !== false) break; // still blocked after fresh reads → real liquidity
  } else {
    await new Promise(r => setTimeout(r, 5000));
  }
}
await dlmm.refetchStates();
console.log(`pool active bin now: ${dlmm.lbPair.activeId} (market bin ${marketBin})`);

// 3) redeposit the FULL wallet TBB at the (new) active bin — stable read
const freshTBB = await getWalletTBBStable(conn, wallet.publicKey);
console.log(`wallet TBB (stable read): ${(Number(freshTBB) / 1e6).toLocaleString()}`);
if (freshTBB > 0n) {
  await depositOneSided(conn, dlmm, wallet, freshTBB);
} else {
  console.log('no TBB in wallet to redeposit');
}

// 4) sweep any SOL above the reserve to treasury (threshold-gated as usual)
await sweepSOL(conn, wallet);
console.log('done — verify with: node src/cli.mjs status');
