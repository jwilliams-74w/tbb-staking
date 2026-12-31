// One-off: test the SDK's canSyncWithMarketPrice check live
import { getConnection, getPool } from '../src/lib.mjs';
import { fetchJupiterTBBPrice } from '../src/strategy.mjs';

const conn = getConnection();
const dlmm = await getPool(conn);
await dlmm.refetchStates();
let marketPrice = null;
for (let i = 0; i < 5 && marketPrice == null; i++) {
  marketPrice = await fetchJupiterTBBPrice();
  if (marketPrice == null) await new Promise(r => setTimeout(r, 3000));
}
if (marketPrice == null) throw new Error('jupiter price unavailable after retries');
const marketBinId = dlmm.getBinIdFromPrice(Number(dlmm.toPricePerLamport(marketPrice)), false);
const activeBinId = dlmm.lbPair.activeId;
console.log('active bin:', activeBinId, '| market bin:', marketBinId, '| price:', marketPrice.toExponential(4));
console.log('canSyncWithMarketPrice:', dlmm.canSyncWithMarketPrice(marketPrice, activeBinId));
console.log('binArrayBitmapExtension present:', !!dlmm.binArrayBitmapExtension?.account);
