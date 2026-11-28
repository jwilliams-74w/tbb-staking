// TBB DLMM Bot — decision loop (one cycle = poll → decide → act)
import { config } from "./config.mjs";
import { fmtTBB, fmtSOL } from "./lib.mjs";
import { readState, writeState } from "./state.mjs";
import {
  claimableFeeSOL, claimableFeeTBB, positionTBB,
  depositOneSided, harvestAndReanchor, claimFeesOnly, sweepSOL,
  fetchJupiterTBBPrice, syncPoolToJupiter, getWalletTBBAvailable,
  removeAllPositions,
} from "./strategy.mjs";

/**
 * Run one decision cycle. Returns { action, detail } for logging.
 *
 * Decision rules (checked in order):
 *   1. No position            → deposit target amount (one-sided TBB at active bin)
 *   2. Price DROPPED since last poll → close & re-open at current price
 *      (new position: 0% below, 100 bins above — sell-side ladder)
 *   3. Wallet+fees >= harvest threshold (1 SOL) → harvest & re-anchor
 *   4. Active bin left the position's range → re-anchor
 *   5. Wallet+fees >= sweep threshold (1 SOL) → sweep to fee destination
 *   6. Otherwise → hold
 *
 * Last poll price/bin is persisted in logs/state.json.
 */
export async function runCycle(conn, dlmm, wallet, snap) {
  const feeSOL = snap.position ? claimableFeeSOL(snap.position) : 0n;
  const feeTBB = snap.position ? claimableFeeTBB(snap.position) : 0n;
  const state = readState();

  // Case 1: no position at all
  if (!snap.position) {
    if (snap.tbbRaw < config.targetDepositTBB) {
      const detail = `no position; wallet has ${fmtTBB(snap.tbbRaw)} TBB but target is ${fmtTBB(config.targetDepositTBB)} — fund the wallet`;
      console.log(`ACTION: wait — ${detail}`);
      return { action: "wait", detail };
    }
    console.log(`ACTION: deposit ${fmtTBB(config.targetDepositTBB)} TBB one-sided, bins [${snap.activeBinId}..${snap.activeBinId + config.binsAboveActive}]`);
    await depositOneSided(conn, dlmm, wallet, config.targetDepositTBB);
    // persist this poll's price as the anchor for the price-drop rule
    writeState({ lastPollBinId: snap.activeBinId, lastPollPrice: snap.activeBinPrice, ts: new Date().toISOString() });
    return { action: "deposit", detail: `deposited ${fmtTBB(config.targetDepositTBB)} TBB` };
  }

  // position exists — aggregate across ALL positions (wide ranges use 2+)
  const positionsLower = Math.min(...snap.allPositions.map(p => p.positionData.lowerBinId));
  const positionsUpper = Math.max(...snap.allPositions.map(p => p.positionData.upperBinId));
  const maxBinIdExpected = snap.activeBinId + config.binsAboveActive;
  const lowerBin = positionsLower;
  const upperBin = positionsUpper;
  // harvest trigger: wallet SOL balance + claimable fees >= threshold (1 SOL)
  const walletPlusFees = BigInt(snap.solLamports) + feeSOL;
  const feesReady = walletPlusFees >= config.harvestFeeThresholdLamports;

  // price-drop rule: current active bin lower than the one recorded last poll
  const lastPollBinId = state.lastPollBinId;
  const priceDropped = lastPollBinId !== undefined && snap.activeBinId < lastPollBinId;

  console.log(
    `state: active=${snap.activeBinId} (last poll ${lastPollBinId ?? "—"}) pos=[${lowerBin}..${upperBin}] ` +
    `wallet+fees=${fmtSOL(walletPlusFees)} SOL (harvest at ${fmtSOL(config.harvestFeeThresholdLamports)}, ` +
    `sweep at ${fmtSOL(config.sweepThresholdLamports)}) ` +
    `posTBB=${fmtTBB(positionTBB(snap.position))} feeTBB=${fmtTBB(feeTBB)} ` +
    `${priceDropped ? "⚠️ PRICE DROPPED" : ""}`
  );

  // record this poll's price as the new anchor (AFTER reading it for the rule)
  writeState({ lastPollBinId: snap.activeBinId, lastPollPrice: snap.activeBinPrice, ts: new Date().toISOString() });

  // Case 2: price dropped since last poll → close & re-open at current price
  if (priceDropped) {
    console.log(`ACTION: re-anchor (price dropped: bin ${lastPollBinId} → ${snap.activeBinId})`);
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    return { action: "reanchor", detail: `price drop bin ${lastPollBinId}→${snap.activeBinId}` };
  }

  // Case 3: wallet+fees reached harvest threshold → harvest & re-anchor
  if (feesReady) {
    console.log(`ACTION: harvest & re-anchor (wallet+fees ≥ ${fmtSOL(config.harvestFeeThresholdLamports)})`);
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    return { action: "reanchor", detail: "wallet+fees>=threshold" };
  }

  // Case 3b: idle TBB sitting in the wallet → fold it into the ladder
  // (harvest + redeposit everything: returned TBB + wallet TBB)
  if (snap.tbbRaw >= 1_000_000n) { // ≥ 1 TBB idle
    console.log(`ACTION: fold-in — ${fmtTBB(snap.tbbRaw)} idle TBB in wallet; re-anchoring with full balance`);
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    return { action: "foldin", detail: `${fmtTBB(snap.tbbRaw)} idle TBB folded in` };
  }

  // Case 3c: Jupiter market-price sync — pool stale vs market?
  if (config.jupiterSyncEnabled) {
    const marketPrice = await fetchJupiterTBBPrice();
    if (marketPrice !== null) {
      await dlmm.refetchStates();
      const syncRes = await syncPoolToJupiter(conn, dlmm, wallet, marketPrice);
      if (syncRes === "blocked") {
        // our own liquidity blocks goToABin's path — remove ONLY, then sync,
        // then redeposit at the synced price
        console.log("ACTION: remove → jupiter sync → redeposit (path blocked by own liquidity)");
        await removeAllPositions(conn, dlmm, wallet, snap);
        // after removal the path is clear — sync the pool to market
        await dlmm.refetchStates();
        const sync2 = await syncPoolToJupiter(conn, dlmm, wallet, marketPrice);
        // redeposit at the (now-synced) active bin
        const fresh = await getWalletTBBAvailable(conn, wallet.publicKey);
        if (fresh > 0n) {
          await depositOneSided(conn, dlmm, wallet, fresh);
        } else if (config.dryRun) {
          console.log("  dry-run: positions still hold the TBB (remove was simulated) — redeposit skipped");
        }
        return { action: "sync+reanchor", detail: `removed, synced pool to jupiter (${sync2 ? "synced" : "within tolerance after remove"}), redeposited` };
      }
      if (syncRes) {
        return { action: "sync", detail: `pool synced to jupiter bin (gap was ${Math.abs(dlmm.getBinIdFromPrice(Number(dlmm.toPricePerLamport(marketPrice)), false) - snap.activeBinId)} bins)` };
      }
    }
  }

  // Case 4: active bin left the position range entirely, OR the position shape
  // is wrong (should span [active .. active+100]) → re-anchor
  const shapeOK = snap.allPositions.length >= 1 &&
    positionsUpper === maxBinIdExpected &&
    positionsLower === snap.activeBinId;
  if (!shapeOK || snap.activeBinId < positionsLower || snap.activeBinId > positionsUpper) {
    const why = !shapeOK
      ? `wrong shape (pos [${positionsLower}..${positionsUpper}], want [${snap.activeBinId}..${maxBinIdExpected}])`
      : `active bin ${snap.activeBinId} outside position [${positionsLower}..${positionsUpper}]`;
    console.log(`ACTION: re-anchor (${why})`);
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    return { action: "reanchor", detail: why };
  }

  // Case 5: sweep check: wallet SOL + claimable fees >= SWEEP_THRESHOLD_LAMPORTS
  if (config.feeDestinationWallet && walletPlusFees >= config.sweepThresholdLamports) {
    console.log(`ACTION: sweep — wallet+fees ${fmtSOL(walletPlusFees)} ≥ ${fmtSOL(config.sweepThresholdLamports)} threshold`);
    await sweepSOL(conn, wallet);
    return { action: "sweep", detail: `wallet+fees ${fmtSOL(walletPlusFees)}` };
  }

  console.log("ACTION: hold");
  return { action: "hold", detail: "no threshold met" };
}
