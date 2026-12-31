// TBB DLMM Bot — decision loop (one cycle = poll → decide → act)
import { config } from "./config.mjs";
import { fmtTBB, fmtSOL, sendTx } from "./lib.mjs";
import { readState, writeState } from "./state.mjs";
import {
  claimableFeeSOL, claimableFeeTBB, positionTBB, positionSOL,
  depositOneSided, harvestAndReanchor, claimFeesOnly, sweepSOL,
  fetchJupiterTBBPrice, syncPoolToJupiter, getWalletTBBAvailable,
  getWalletTBBStable, removeAllPositions,
} from "./strategy.mjs";
import { appendEvent } from "./events.mjs";

/**
 * Run one decision cycle. Returns { action, detail } for logging.
 *
 * Decision rules (checked in order):
 *   1. No position            → deposit target amount (one-sided TBB at active bin)
 *   2. Price DROPPED since last poll → close & re-open at current price
 *      (new position: 0% below, 100 bins above — sell-side ladder)
 *   3. Wallet+fees >= harvest threshold (1 SOL) → harvest & re-anchor
 *   3b. ≥1 idle TBB in wallet → fold-in (harvest + redeposit full balance)
 *   3c. SOL inside the position (sales) >= BANK_SALES threshold → harvest &
 *       re-anchor (bank the sales to wallet, sweep to treasury)
 *   3c-2. Pool active bin >= ladder floor + TRAIL_REANCHOR_BINS →
 *       re-anchor floor up to the current price (sell from current price,
 *       not a stale lower anchor; banks in-position SOL on the remove)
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
  const lowerBin = positionsLower;
  const upperBin = positionsUpper;
  // harvest trigger: wallet SOL balance + claimable fees >= threshold (1 SOL)
  const walletPlusFees = BigInt(snap.solLamports) + feeSOL;
  const feesReady = walletPlusFees >= config.harvestFeeThresholdLamports;

  // drift rule (spec: strategy.mjs header): the ladder floor (positionsLower)
  // is our anchor; re-anchor only when the active bin has fallen >=
  // DRIFT_REANCHOR_BINS below it. Wire the env knob in — previously ANY 1-bin
  // dip triggered a full remove+re-deposit (~78 churns/day, 89% claiming zero
  // fees, pulling liquidity right when dip-buyers arrive and pay fees).
  const lastPollBinId = state.lastPollBinId;
  const droppedBins = positionsLower - snap.activeBinId; // >0 = price below ladder floor
  const driftedTooFar = droppedBins >= config.driftReanchorBins;

  const totalPosTBB = snap.allPositions.reduce((a, p) => a + positionTBB(p), 0n);

  console.log(
    `state: active=${snap.activeBinId} (anchor ${positionsLower}, last poll ${lastPollBinId ?? "—"}) pos=[${lowerBin}..${upperBin}] ` +
    `wallet+fees=${fmtSOL(walletPlusFees)} SOL (harvest at ${fmtSOL(config.harvestFeeThresholdLamports)}, ` +
    `sweep at ${fmtSOL(config.sweepThresholdLamports)}) ` +
    `posTBB=${fmtTBB(totalPosTBB)} (all ${snap.allPositions.length} pos) feeTBB=${fmtTBB(feeTBB)} ` +
    `${driftedTooFar ? `⚠️ DRIFTED ${droppedBins} bins below anchor (tolerance ${config.driftReanchorBins})` : ""}`
  );

  // record this poll's price as the new anchor (AFTER reading it for the rule)
  writeState({ lastPollBinId: snap.activeBinId, lastPollPrice: snap.activeBinPrice, ts: new Date().toISOString() });

  // Case 2: price drifted >= DRIFT_REANCHOR_BINS below the ladder floor →
  // close & re-open at current price (small wiggles stay in the pool earning)
  if (driftedTooFar) {
    console.log(`ACTION: re-anchor (drifted ${droppedBins} bins below anchor ${positionsLower} ≥ tolerance ${config.driftReanchorBins})`);
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    return { action: "reanchor", detail: `drift ${droppedBins} bins below anchor (tol ${config.driftReanchorBins})` };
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

  // Case 3c: bank the sales — SOL sitting INSIDE the ladder (TBB sold to
  // traders as price climbed) crossed the threshold. harvestAndReanchor
  // removes → banks the SOL to the wallet → redeposits the remaining TBB as
  // a fresh ladder at the current price → sweeps everything above the reserve
  // to the treasury. Without this, sale proceeds sit in the bins invisible to
  // the wallet+fees harvest trigger, and a price retrace would convert them
  // right back into TBB.
  const posSOL = snap.allPositions.reduce((a, p) => a + positionSOL(p), 0n);
  if (posSOL >= config.bankSalesThresholdLamports) {
    console.log(`ACTION: harvest & re-anchor (bank the sales — ${fmtSOL(posSOL)} SOL sitting in the ladder ≥ ${fmtSOL(config.bankSalesThresholdLamports)} threshold)`);
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    return { action: "reanchor", detail: `bank-the-sales: ${fmtSOL(posSOL)} SOL in position` };
  }

  // Case 3c-2: trail the price UP — the ladder floor has fallen TRAIL_
  // REANCHOR_BINS below the pool's active bin (price rose through the low
  // bins; they now hold SOL, and the floor is stale). The floor must sit at
  // the real price so we sell into strength from the current price. We trail
  // the POOL's active bin — not the raw Jupiter bin — because deposits anchor
  // at the pool bin and the pool is already kept within SYNC_TOLERANCE_BINS
  // of Jupiter by the sync rule; trailing the raw market bin instead churns
  // remove+redeposit every poll when the pool can't sync (blocked path),
  // which happened 2026-12-22. harvestAndReanchor banks ALL in-position SOL to
  // the wallet on the remove (no retrace risk) and re-floors at the pool bin.
  const riseBins = snap.activeBinId - lowerBin;
  if (riseBins >= config.trailReanchorBins) {
    console.log(`ACTION: harvest & re-anchor (trail the price up — pool bin ${snap.activeBinId} is ${riseBins} bins above ladder floor ${lowerBin} ≥ tolerance ${config.trailReanchorBins})`);
    await harvestAndReanchor(conn, dlmm, wallet, snap);
    return { action: "reanchor", detail: `trail-up: pool bin ${snap.activeBinId} vs floor ${lowerBin} (+${riseBins})` };
  }
  console.log(`  trail: pool bin ${snap.activeBinId} vs ladder floor ${lowerBin} — floor current (tolerance ${config.trailReanchorBins})`);

  // Case 3d: Jupiter market-price sync — pool stale vs market?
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
        // redeposit at the (now-synced) active bin — via the STABLE read
        // loop: a single getWalletTBBAvailable here read a stale pre-remove
        // balance (0) and deposited nothing, stranding the ladder until a
        // later fold-in (seen live 2026-12-22 and again 2026-12-25).
        const fresh = await getWalletTBBStable(conn, wallet.publicKey);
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

  // Case 4: re-anchor only for real shape problems:
  //   a) ladder width wrong (should span exactly BINS_ABOVE_ACTIVE from its floor)
  //   b) price pumped ABOVE the ladder top — all TBB sold, position is dead
  //   c) drift beyond tolerance (checked above as Case 2; kept here as a catch-all)
  // Within-tolerance drift below the floor is fine — the remaining bins still
  // sell TBB into buy pressure as the price recovers.
  const ladderWidth = positionsUpper - positionsLower;
  const priceAboveLadder = snap.activeBinId > positionsUpper;
  const shapeOK = snap.allPositions.length >= 1 &&
    ladderWidth === config.binsAboveActive &&
    !priceAboveLadder &&
    !driftedTooFar;
  if (!shapeOK) {
    const why = priceAboveLadder
      ? `price pumped above ladder top (active ${snap.activeBinId} > ${positionsUpper}) — position fully sold`
      : ladderWidth !== config.binsAboveActive
        ? `wrong ladder width (pos [${positionsLower}..${positionsUpper}] = ${ladderWidth} bins, want ${config.binsAboveActive})`
        : `drifted ${droppedBins} bins below anchor (tol ${config.driftReanchorBins})`;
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
