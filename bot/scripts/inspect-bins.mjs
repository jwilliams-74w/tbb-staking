// One-off: inspect bins between pool active bin and the Jupiter market bin
// to see whose liquidity blocks goToABin (foreign bins vs our own stale state).
import { getConnection, getPool } from '../src/lib.mjs';
import { fetchJupiterTBBPrice, getWalletTBBAvailable } from '../src/strategy.mjs';

const conn = getConnection();
const dlmm = await getPool(conn);
await dlmm.refetchStates();
const activeBinId = dlmm.lbPair.activeId;
console.log('pool active bin:', activeBinId);

let marketPrice = null;
for (let i = 0; i < 5 && marketPrice == null; i++) {
  marketPrice = await fetchJupiterTBBPrice();
  if (marketPrice == null) await new Promise(r => setTimeout(r, 3000));
}
if (marketPrice == null) throw new Error('jupiter price unavailable after retries');
console.log('jupiter market price:', marketPrice.toExponential(4), 'SOL/TBB');
const marketBinId = dlmm.getBinIdFromPrice(Number(dlmm.toPricePerLamport(marketPrice)), false);
console.log('market bin:', marketBinId);

// scan the FULL bin arrays (-6 and -5 → bins -420..-281) plus margin, to find
// whatever liquidity the bin-array-level bitmap check sees
const lo = -430;
const hi = -270;
const bins = await dlmm.getBinsBetweenLowerAndUpperBound(lo, hi);
const arr = (bins && (bins.bins || bins)) || [];
let foreign = 0;
for (const b of arr) {
  const x = Number(b.xAmount.toString()) / 1e6;   // TBB side
  const y = Number(b.yAmount.toString()) / 1e9;   // SOL side
  if (x > 0 || y > 0) {
    const ours = (binId) => binId >= -360 && binId <= -320; // our ladder range
    console.log(`bin ${b.binId}: ${x.toFixed(2)} TBB | ${y.toFixed(6)} SOL ${ours(b.binId) ? '(our range)' : '(FOREIGN)'}`);
    if (!ours(b.binId)) foreign++;
  }
}
console.log('foreign bins with liquidity in arrays -7..-4:', foreign);
