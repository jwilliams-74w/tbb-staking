// TBB DLMM Bot — shared runtime helpers: connection, pool handle, tx send
import { Connection, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import DLMM from "./meteora.mjs";
import { config } from "./config.mjs";

export const POOL = {
  address: config.poolAddress,
  // known pool facts (verified via dlmm.datapi.meteora.ag)
  binStep: 100,           // 1% price step per bin
  baseFeePct: 1.0,
  tbbMint: "42cXQvAAr7hcPBPWAS4ocVtDyeJ4Fa6gRR2uG4gppump",
  solMint: "So11111111111111111111111111111111111111112",
  TBB_DECIMALS: 6,
  SOL_DECIMALS: 9,
};

export const TOKEN_2022_PROGRAM_ID = (await import("@solana/spl-token")).TOKEN_2022_PROGRAM_ID.toBase58();

export function getConnection() {
  return new Connection(config.rpcUrl, "confirmed");
}

export async function getPool(conn, poolAddress = POOL.address) {
  return DLMM.create(conn, new PublicKey(poolAddress), { cluster: "mainnet-beta" });
}

export function fmtTBB(raw) {
  return (Number(raw) / 10 ** POOL.TBB_DECIMALS).toLocaleString("en-US", { maximumFractionDigits: 2 });
}
export function fmtSOL(raw) {
  return (Number(raw) / 10 ** POOL.SOL_DECIMALS).toLocaleString("en-US", { maximumFractionDigits: 6 });
}
export function fmtSOLShort(raw) {
  return (Number(raw) / 10 ** POOL.SOL_DECIMALS).toFixed(4);
}

/**
 * Snapshot of everything the strategy needs to decide + act:
 * pool state, our position, wallet balances.
 */
export async function snapshot(conn, dlmm, walletPubkey) {
  await dlmm.refetchStates();
  const activeBin = await dlmm.getActiveBin();
  const { userPositions } = await dlmm.getPositionsByUserAndLbPair(walletPubkey);
  const position = userPositions[0] ?? null; // single-position strategy

  const solLamports = await conn.getBalance(walletPubkey);
  let tbbRaw = 0n;
  try {
    const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
    const ata = getAssociatedTokenAddressSync(
      new PublicKey(POOL.tbbMint), walletPubkey, false,
      new PublicKey(TOKEN_2022_PROGRAM_ID)
    );
    const bal = await conn.getTokenAccountBalance(ata);
    tbbRaw = BigInt(bal.value.amount);
  } catch {
    tbbRaw = 0n; // ATA missing = 0 balance
  }

  return {
    activeBinId: activeBin.binId,
    activeBinPrice: Number(dlmm.fromPricePerLamport(Number(activeBin.price))),
    position: userPositions[0] ?? null, // primary position (legacy field)
    allPositions: userPositions,        // ALL positions (strategy may use >1 for wide ranges)
    solLamports,
    tbbRaw,
    poolBinStep: dlmm.lbPair.binStep,
    positionCount: userPositions.length,
  };
}

/**
 * Send a DLMM-built transaction with priority fee prepended and robust confirm.
 * Returns { sig, simulated, error }.
 */
export async function sendTx(conn, tx, signers, { dryRun = config.dryRun, label = "tx" } = {}) {
  const finalTx = prependPriorityFee(tx);
  if (dryRun) {
    const sim = await simulateOnly(conn, finalTx, signers);
    const tail = sim.logs ? ` — ${(sim.logs || []).slice(-3).join(" | ")}` : "";
    console.log(`  [dry-run] ${label}: simulation ${sim.ok ? "OK" : "FAILED"}${tail}`);
    return { sig: "DRY-RUN", simulated: sim.ok, error: sim.error };
  }
  const sig = await sendAndConfirm(conn, finalTx, signers, label);
  return { sig, simulated: true };
}

// --- internals ---

function prependPriorityFee(tx) {
  const dupe = new Transaction();
  dupe.add(
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityFeeMicroLamports }),
  );
  for (const ix of tx.instructions) dupe.add(ix);
  return dupe;
}

async function simulateOnly(conn, tx, signers) {
  try {
    if (!tx.feePayer) tx.feePayer = signers[0].publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
    const sim = await conn.simulateTransaction(tx);
    return { ok: sim.value.err === null, logs: sim.value.logs, error: sim.value.err };
  } catch (e) {
    return { ok: false, logs: null, error: String(e) };
  }
}

async function sendAndConfirm(conn, tx, signers, label) {
  let lastErr = null;
  for (let attempt = 1; attempt <= config.maxTxSendRetries; attempt++) {
    try {
      // fresh blockhash each attempt
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
      tx.recentBlockhash = blockhash;
      tx.feePayer = signers[0].publicKey;
      for (const s of signers) tx.partialSign(s);
      const sig = await conn.sendRawTransaction(tx.serialize({ requireAllSignatures: false }), {
        skipPreflight: true,
        maxRetries: 4,
      });
      const res = await conn.confirmTransaction(
        { signature: sig, blockhash, lastValidBlockHeight }, "confirmed"
      );
      if (res.value.err) throw new Error(`on-chain failure: ${JSON.stringify(res.value.err)}`);
      console.log(`  ${label}: https://solscan.io/tx/${sig}`);
      return sig;
    } catch (e) {
      lastErr = e;
      console.warn(`  ${label}: attempt ${attempt}/${config.maxTxSendRetries} failed: ${e.message}`);
      if (attempt < config.maxTxSendRetries) await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
