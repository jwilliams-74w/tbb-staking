// TBB DLMM Bot — single-sided TBB strategy
//
// Strategy (per Jason's spec):
//   * Deposit ONLY TBB (token X) into the TBB-SOL DLMM pool — never SOL.
//     Done via StrategyParameters.singleSidedX with minBinId = activeBinId:
//     all TBB lands in the active bin, acting as sell-side depth at the
//     current pool price.
//   * As traders buy TBB (swap SOL->TBB), they consume our bin; fees accrue
//     in SOL (token Y) to the position.
//   * CYCLE: when unclaimed fees >= threshold OR active bin drifted >=
//     DRIFT_REANCHOR_BINS from our anchor, remove ALL liquidity
//     (shouldClaimAndClose: claims SOL fees + returns unconsumed TBB),
//     then re-deposit the TBB at the NEW current active bin.
//   * SOL fees accumulate in the bot wallet (optionally forwarded to a
//     fee destination wallet).
//
// Note on position ownership: remove/claim txs must be signed by the
// position owner (the bot wallet). Fees claim to the owner (or
// FEE_DESTINATION_WALLET if set on-chain).

import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { BN } from "bn.js";
import { StrategyType } from "./meteora.mjs";
import { config } from "./config.mjs";
import { POOL, fmtTBB, fmtSOL, sendTx } from "./lib.mjs";
import { appendEvent } from "./events.mjs";

// ---------------------------------------------------------------- reading

export function positionTBB(pos) {
  // positionData.totalXAmount is a decimal string of raw units
  return BigInt(pos.positionData.totalXAmount ?? "0");
}

export function positionSOL(pos) {
  return BigInt(pos.positionData.totalYAmount ?? "0");
}

export function claimableFeeSOL(pos) {
  return BigInt(pos.positionData.feeY.toString());
}

export function claimableFeeTBB(pos) {
  return BigInt(pos.positionData.feeX.toString());
}

// ---------------------------------------------------------------- actions

/** Live SOL balance of the bot wallet (0n on RPC failure). */
export async function walletSOLBalance(conn, walletPubkey) {
  try {
    return BigInt(await conn.getBalance(walletPubkey));
  } catch (e) {
    console.warn(`  WARN: SOL balance read failed: ${e.message}`);
    return 0n;
  }
}

/**
 * Deposit TBB-only at the current active bin, spanning [active .. active+100].
 * One-sided X: all TBB lands in the active bin and the bins above (sell-side
 * ladder from current price up).
 *
 * Solana limits position-account realloc to ~10KB per tx (~90 bins; the SDK
 * chunks at 70). For ranges wider than 70 bins this uses a two-step deposit:
 *   chunk 1: initialize position [active .. active+70]
 *   chunk 2: addLiquidityByStrategyChunkable [active+71 .. active+100]
 *            (auto-expands the position, splits into multiple txs if needed)
 */
export async function depositOneSided(conn, dlmm, wallet, amountTBBRaw) {
  await dlmm.refetchStates();
  const activeBin = await dlmm.getActiveBin();
  const position = Keypair.generate();

  const minBinId = activeBin.binId;                          // 0% below — starts AT current price
  const maxBinId = activeBin.binId + config.binsAboveActive; // 100 bins above
  const label = `deposit ${fmtTBB(amountTBBRaw)} TBB into bins ${minBinId}..${maxBinId} (active ${activeBin.binId}, price ${dlmm.fromPricePerLamport(Number(activeBin.price))})`;

  const CHUNK = 70; // MAX position width is 70 bins INCLUSIVE (Meteora InvalidPositionWidth)

  if (config.binsAboveActive < CHUNK) {
    // narrow range — single transaction
    const tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: position.publicKey,
      user: wallet.publicKey,
      totalXAmount: new BN(amountTBBRaw.toString()),
      totalYAmount: new BN(0),
      strategy: { minBinId, maxBinId, strategyType: StrategyType.Spot, singleSidedX: true },
    });
    return finishDeposit(conn, wallet, position, activeBin, minBinId, maxBinId, amountTBBRaw, await sendTx(conn, tx, [wallet, position], { label }));
  }

  // wide range — chunked deposit as MULTIPLE POSITIONS (each ≤ 70 bins wide:
  // Meteora InvalidPositionWidth limit; a position can't span more).
  // Split the amount so per-bin liquidity is uniform across the whole ladder.
  // Spot one-sided-X capacities: the bin at minBinId of each position counts
  // half, bins above count full:
  //   position 1 [min .. min+69]    → 69 full bins + 0.5 = 69.5 units
  //   position 2 [min+70 .. max]    → 30 full bins = 30 units
  //   total range [min .. min+100]  → 100.5 units
  const binsAbove1 = CHUNK - 1; // 69 bins above active in position 1
  const perUnit = Number(amountTBBRaw) / (config.binsAboveActive + 0.5);
  const amt1 = BigInt(Math.round(perUnit * (binsAbove1 + 0.5)));
  const amt2 = amountTBBRaw - amt1;

  // position 1: [active .. active+69]
  const tx1 = await dlmm.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: position.publicKey,
    user: wallet.publicKey,
    totalXAmount: new BN(amt1.toString()),
    totalYAmount: new BN(0),
    strategy: {
      minBinId,
      maxBinId: minBinId + binsAbove1,
      strategyType: StrategyType.Spot,
      singleSidedX: true,
    },
  });
  const r1 = await sendTx(conn, tx1, [wallet, position], {
    label: `${label} [pos 1: bins ${minBinId}..${minBinId + binsAbove1}]`,
  });
  if (!r1.simulated) return r1;

  // position 2: [active+70 .. active+100] — a second, independent position
  if (config.dryRun) {
    console.log("  dry-run: position 1 simulated only — position 2 skipped");
    return r1;
  }
  const position2 = Keypair.generate();
  const tx2 = await dlmm.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: position2.publicKey,
    user: wallet.publicKey,
    totalXAmount: new BN(amt2.toString()),
    totalYAmount: new BN(0),
    strategy: {
      minBinId: minBinId + binsAbove1 + 1,
      maxBinId,
      strategyType: StrategyType.Spot,
      singleSidedX: true,
    },
  });
  const r2 = await sendTx(conn, tx2, [wallet, position2], {
    label: `${label} [pos 2: bins ${minBinId + binsAbove1 + 1}..${maxBinId}]`,
  });
  if (!r2.simulated) return r2;
  const lastSig = r2.sig !== "DRY-RUN" ? r2.sig : r1.sig;
  return finishDeposit(conn, wallet, position, activeBin, minBinId, maxBinId, amountTBBRaw, { sig: lastSig, simulated: true });
}

function finishDeposit(conn, wallet, position, activeBin, minBinId, maxBinId, amountTBBRaw, res) {
  if (!res.simulated) console.warn("  NOTE: dry-run only — nothing on-chain");
  if (res.sig && res.sig !== "DRY-RUN") {
    appendEvent({
      type: "deposit",
      sig: res.sig,
      amountTBB: amountTBBRaw.toString(),
      binId: activeBin.binId,
      minBinId,
      maxBinId,
      pricePerLamport: activeBin.price?.toString?.() ?? String(activeBin.price),
    });
  }
  return res;
}

/**
 * Full harvest + re-anchor cycle:
 *   1. remove 100% liquidity + claim fees (shouldClaimAndClose)
 *      → unconsumed TBB + SOL fees land in the wallet
 *   2. re-deposit ALL returned TBB at the NEW active bin (current price)
 *
 * Any SOL sitting in the wallet (harvested fees) is left in the wallet /
 * forwarded per FEE_DESTINATION_WALLET handling in harvestFeetransfer.
 */
/**
 * Remove ALL positions (100% + claim fees + close). Returns the remove sig
 * (or null in dry-run). Does NOT redeposit.
 */
export async function removeAllPositions(conn, dlmm, wallet, snap) {
  const positions = snap.allPositions && snap.allPositions.length
    ? snap.allPositions
    : (snap.position ? [snap.position] : []);
  if (!positions.length) throw new Error("No position to remove");

  let removeSig = null;
  let removedSOLTokens = 0n; let removedTBBTokens = 0n;
  for (const pos of positions) {
    const posTBB = BigInt(pos.positionData.totalXAmount ?? "0");
    const posSOL = BigInt(pos.positionData.totalYAmount ?? "0");
    if (posTBB === 0n && posSOL === 0n) {
      // empty position (e.g. leftover from an interrupted flow) — close it to recover rent
      console.log(`  closing empty position ${pos.publicKey.toBase58().slice(0, 8)} (no liquidity)`);
      try {
        const closeTx = await dlmm.closePositionIfEmpty({ owner: wallet.publicKey, position: pos });
        const r = await sendTx(conn, closeTx, [wallet], { label: `close empty position ${pos.publicKey.toBase58().slice(0, 8)}` });
        if (r.sig && r.sig !== "DRY-RUN") removeSig = r.sig;
      } catch (e) {
        console.warn(`  WARN: could not close empty position ${pos.publicKey.toBase58().slice(0, 8)}: ${e.message}`);
      }
      continue;
    }
    const binIds = pos.positionData.positionBinData.map(b => b.binId);
    const fromBinId = pos.positionData.lowerBinId;
    const toBinId = pos.positionData.upperBinId;
    const feeSOL = claimableFeeSOL(pos);

    console.log(`  removing position ${pos.publicKey.toBase58().slice(0, 8)} bins ${fromBinId}..${toBinId} (${binIds.length} active bins), claiming ${fmtSOL(feeSOL)} SOL fees`);

    const txs = await dlmm.removeLiquidity({
      user: wallet.publicKey,
      position: pos.publicKey,
      fromBinId,
      toBinId,
      bps: new BN(10_000), // 100%
      shouldClaimAndClose: true,
    });

    for (const tx of txs) {
      const r = await sendTx(conn, tx, [wallet], { label: `remove+claim+close ${pos.publicKey.toBase58().slice(0, 8)} (${fromBinId}..${toBinId})` });
      if (!r.simulated) {
        console.log("  dry-run: remove/claim simulated only — re-deposit skipped (TBB returns to wallet only on real execution)");
        return { done: false, sig: null };
      }
      if (r.sig && r.sig !== "DRY-RUN") removeSig = r.sig;
    }
    removedSOLTokens += BigInt(pos.positionData.feeY.toString());
    removedTBBTokens += BigInt(pos.positionData.feeX.toString());
  }

  if (removeSig) {
    appendEvent({
      type: "harvest",
      sig: removeSig,
      feeSOL: removedSOLTokens.toString(),
      feeTBB: removedTBBTokens.toString(),
      // SOL-side value the position(s) accrued (TBB sold to traders + fees) —
      // used by the dashboard to score the cycle as a win/loss
      solSide: positions.reduce((a, p) => a + BigInt(p.positionData.totalYAmount ?? "0"), 0n).toString(),
      tbbRemaining: positions.reduce((a, p) => a + BigInt(p.positionData.totalXAmount ?? "0"), 0n).toString(),
      fromBinId: positions[0].positionData.lowerBinId,
      toBinId: positions[positions.length - 1].positionData.upperBinId,
    });
  }
  return { done: true, sig: removeSig };
}

/**
 * Full harvest + re-anchor cycle:
 *   1. remove 100% liquidity + claim fees (shouldClaimAndClose)
 *      → unconsumed TBB + SOL fees land in the wallet
 *   2. re-deposit ALL returned TBB at the NEW active bin (current price)
 */
export async function harvestAndReanchor(conn, dlmm, wallet, snap) {
  const removal = await removeAllPositions(conn, dlmm, wallet, snap);
  if (!removal.done) return { done: false, reason: "dry-run stopped after remove" };

  // fresh state: where is the price now?
  await dlmm.refetchStates();
  const fresh = await snapshotLite(conn, dlmm, wallet.publicKey);

  // re-deposit whatever TBB the wallet now holds (returned from the position;
  // if traders consumed part of the bin, the returned amount reflects that).
  // Uses the STABLE two-consecutive-reads loop (getWalletTBBStable) so a
  // stale RPC balance right after the remove can never make us redeposit 0.
  const freshWalletTBB = await getWalletTBBStable(conn, wallet.publicKey);
  if (freshWalletTBB > 0n) {
    console.log(`  re-anchoring at active bin ${fresh.activeBinId} (was ${snap.activeBinId}) — redepositing ${fmtTBB(freshWalletTBB)} TBB`);
    await depositOneSided(conn, dlmm, wallet, freshWalletTBB);
  } else {
    console.log("  wallet holds no TBB after removal — nothing to re-deposit");
  }

  // sweep harvested SOL to the fee destination, keeping a reserve for fees/rent
  await sweepSOL(conn, wallet);

  return { done: true };
}

/**
 * STABLE wallet-TBB read after a remove/claim. The RPC can serve a STALE
 * token balance right after the remove confirms (the remove lands
 * asynchronously in the ATA) — a single read may return the pre-remove
 * balance (often 0) and the caller then deposits nothing, stranding the
 * whole ladder until fold-in self-heals. RULE (bit twice, 2026-12-13 and
 * 2026-12-22): ANY code path that re-reads the wallet balance right after
 * a remove MUST go through this loop — never a single
 * getWalletTBBAvailable call.
 */
export async function getWalletTBBStable(conn, walletPubkey, { reads = 8, gapMs = 2500 } = {}) {
  let val = 0n;
  let prev = -1n;
  for (let i = 0; i < reads; i++) {
    val = await getWalletTBBAvailable(conn, walletPubkey);
    if (val === prev && val > 0n) break; // two consecutive reads agree
    prev = val;
    await new Promise(r => setTimeout(r, gapMs));
  }
  return val;
}

/**
 * Sweep harvested SOL to the fee destination — but ONLY once the wallet's
 * SOL balance has reached SWEEP_THRESHOLD_LAMPORTS (wallet + claimable fees,
 * checked by the caller). Keeps SOL_RESERVE_LAMPORTS in the bot wallet.
 * Pass force=true (CLI manual sweep) to bypass the threshold check.
 */
export async function sweepSOL(conn, wallet, { force = false } = {}) {
  if (!config.feeDestinationWallet) {
    console.log("  no FEE_DESTINATION_WALLET set — SOL stays in the bot wallet");
    return;
  }
  const dest = new PublicKey(config.feeDestinationWallet);
  if (dest.equals(wallet.publicKey)) return; // same wallet, nothing to do

  // FRESH balance right before sweeping — after a remove/claim the wallet's
  // actual lamports are what matters for the operating reserve, and the
  // snapshot passed in was taken before any harvest cycle paid out.
  const balance = await walletSOLBalance(conn, wallet.publicKey);
  if (!force && balance < config.sweepThresholdLamports) {
    console.log(`  sweep: holding — ${fmtSOL(balance)} SOL < ${fmtSOL(config.sweepThresholdLamports)} threshold`);
    return;
  }
  const sweepable = balance - config.solReserveLamports;
  if (sweepable <= 10_000n) {
    console.log(`  sweep: balance ${fmtSOL(balance)} at/below reserve ${fmtSOL(config.solReserveLamports)} — nothing to sweep`);
    return;
  }

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: wallet.publicKey,
      toPubkey: dest,
      lamports: sweepable,
    })
  );
  const res = await sendTx(conn, tx, [wallet], {
    label: `sweep ${fmtSOL(sweepable)} SOL fees -> ${dest.toBase58()}`,
  });
  if (res.sig && res.sig !== "DRY-RUN") {
    appendEvent({ type: "sweep", sig: res.sig, lamports: sweepable.toString(), to: dest.toBase58() });
  }
}

export async function getWalletTBBAvailable(conn, walletPubkey) {
  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  const { PublicKey } = await import("@solana/web3.js");
  const { POOL, TOKEN_2022_PROGRAM_ID } = await import("./lib.mjs");
  const ata = getAssociatedTokenAddressSync(
    new PublicKey(POOL.tbbMint), walletPubkey, false,
    new PublicKey(TOKEN_2022_PROGRAM_ID)
  );
  // retry a few times: right after a confirm, the balance read can transiently fail
  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      const bal = await conn.getTokenAccountBalance(ata);
      return BigInt(bal.value.amount);
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 1500 * (i + 1)));
    }
  }
  console.warn(`  WARN: TBB balance read failed after remove (won't re-deposit): ${lastErr?.message}`);
  return 0n;
}

/**
 * Claim fees WITHOUT removing liquidity (partial harvest).
 * Used when fee threshold hit but drift is zero and no re-anchor needed.
 */
export async function claimFeesOnly(conn, dlmm, wallet, snap) {
  const pos = snap.position;
  if (!pos) throw new Error("No position");
  const txs = await dlmm.claimAllSwapFee({ owner: wallet.publicKey, positions: [pos] });
  for (const tx of Array.isArray(txs) ? txs : [txs]) {
    await sendTx(conn, tx, [wallet], { label: `claim fees ${fmtSOL(claimableFeeSOL(pos))} SOL` });
  }
}

async function snapshotLite(conn, dlmm, walletPubkey) {
  const activeBin = await dlmm.getActiveBin();
  return { activeBinId: activeBin.binId };
}

// ------------------------------------------------------- jupiter price sync

/**
 * Fetch the TBB market price (SOL per TBB) from Jupiter's price API.
 * Returns null on any failure (bot then just skips the sync check).
 */
export async function fetchJupiterTBBPrice() {
  try {
    const res = await fetch(
      "https://lite-api.jup.ag/price/v3?ids=" + POOL.tbbMint + "," + POOL.solMint
    );
    if (!res.ok) return null;
    const data = await res.json();
    const tbbUsd = Number(data?.[POOL.tbbMint]?.usdPrice);
    const solUsd = Number(data?.[POOL.solMint]?.usdPrice);
    if (!tbbUsd || !solUsd) return null;
    return tbbUsd / solUsd; // SOL per TBB
  } catch {
    return null;
  }
}

/**
 * If the pool's active bin is stale vs the Jupiter market price (beyond
 * SYNC_TOLERANCE_BINS), send the pool's permissionless `goToABin`
 * (syncWithMarketPrice) tx to snap the pool to the market price.
 *
 * `goToABin` requires a liquidity-free path between the current and target
 * bin (checked via canSyncWithMarketPrice); if blocked, report and skip —
 * the bot's own positions sit exactly ON the active bin, so when our own
 * liquidity blocks the path we remove/re-anchor first instead.
 *
 * Returns true if a sync tx was sent (or would have been, in dry-run),
 * "blocked" if the path is blocked, false if within tolerance.
 */
export async function syncPoolToJupiter(conn, dlmm, wallet, marketPriceSOLPerTBB) {
  // convert raw SOL/TBB price → lamport price (what getBinIdFromPrice expects)
  // lamport price = price × 10^(decY - decX) = SOL/TBB × 10^(9-6)
  const marketPriceLamport = Number(
    dlmm.toPricePerLamport(marketPriceSOLPerTBB)
  );
  const marketBinId = dlmm.getBinIdFromPrice(marketPriceLamport, false);
  const activeBinId = dlmm.lbPair.activeId;
  const gap = Math.abs(marketBinId - activeBinId);

  if (gap <= config.syncToleranceBins) {
    console.log(`  jupiter sync: pool bin ${activeBinId} vs market bin ${marketBinId} (gap ${gap}) — within tolerance`);
    return false;
  }

  console.log(`  jupiter sync: pool bin ${activeBinId} STALE vs market bin ${marketBinId} (gap ${gap}, market ${marketPriceSOLPerTBB.toExponential(4)} SOL/TBB) — syncing pool`);

  if (!dlmm.canSyncWithMarketPrice(marketPriceSOLPerTBB, activeBinId)) {
    // our own liquidity likely sits between the bins — remove it, sync, then redeposit
    console.log("  jupiter sync: path blocked by liquidity between bins — need remove → sync → redeposit");
    return "blocked";
  }

  const tx = await dlmm.syncWithMarketPrice(marketPriceSOLPerTBB, wallet.publicKey);
  const r = await sendTx(conn, tx, [wallet], { label: `jupiter sync: goToABin ${activeBinId} → ${marketBinId}` });
  if (r.sig && r.sig !== "DRY-RUN") {
    appendEvent({ type: "sync", sig: r.sig, fromBinId: activeBinId, toBinId: marketBinId, marketPrice: marketPriceSOLPerTBB });
  }
  return true;
}
