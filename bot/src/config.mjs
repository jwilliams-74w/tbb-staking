// TBB DLMM Bot — config loading & validation
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function req(name, fallback = undefined) {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") {
    throw new Error(`Missing required env: ${name}`);
  }
  return v;
}

function num(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number, got: ${v}`);
  return n;
}

export const config = {
  rpcUrl: req("RPC_URL", "https://api.mainnet-beta.solana.com"),
  poolAddress: req("POOL_ADDRESS", "Gc2UacoW7uzE8yYGzvxbNiKV6zHKitNb67a8meZMKsKv"),
  walletJsonPath: req("WALLET_JSON_PATH", path.resolve(__dirname, "../../.keys/tbb-lp-wallet.json")),

  // strategy
  targetDepositTBB: BigInt(num("DEPOSIT_AMOUNT_TBB", 100_000_000n)), // raw units, TBB 6 decimals
  binsAboveActive: num("BINS_ABOVE_ACTIVE", 25),
  harvestFeeThresholdLamports: BigInt(num("HARVEST_FEE_THRESHOLD_LAMPORTS", 100_000)),
  driftReanchorBins: num("DRIFT_REANCHOR_BINS", 4),
  pollIntervalSec: num("POLL_INTERVAL_SEC", 300),
  priorityFeeMicroLamports: num("PRIORITY_FEE_MICRO_LAMPORTS", 200_000),
  dryRun: num("DRY_RUN", 1) === 1,
  feeDestinationWallet: process.env.FEE_DESTINATION_WALLET || null,
  // SOL kept in the bot wallet for fees/rent; everything above this is swept
  // to FEE_DESTINATION_WALLET after each harvest. Sweep re-reads the LIVE
  // balance right before transferring, so the reserve is always honored.
  solReserveLamports: BigInt(num("SOL_RESERVE_LAMPORTS", 250_000_000)),
  // sweep trigger: wallet SOL balance + claimable fees must reach this before
  // anything is transferred to FEE_DESTINATION_WALLET
  sweepThresholdLamports: BigInt(num("SWEEP_THRESHOLD_LAMPORTS", 1_000_000_000)),
  // bank-the-sales trigger: SOL sitting INSIDE the position (TBB sold to
  // traders) must reach this before we harvest & re-anchor to move it out.
  // The wallet+fees harvest trigger above never sees in-position SOL, so on a
  // quiet single-sided ladder the sale proceeds would sit in the bins until
  // price drift forced a re-anchor — and a retrace would convert them back to
  // TBB. This trigger banks them to the wallet (then sweeps to treasury).
  bankSalesThresholdLamports: BigInt(num("BANK_SALES_THRESHOLD_LAMPORTS", 1_000_000_000)),
  // trail-the-price rule: re-anchor the ladder floor UP to the REAL (Jupiter)
  // market price whenever the market has risen this many bins above the
  // floor. 1 = re-anchor on every ≥1-bin rise (checked each poll) so the
  // sell ladder always starts at the real price; raise to 2-3 to cut churn
  // from 1-bin noise wobbles.
  trailReanchorBins: num("TRAIL_REANCHOR_BINS", 1),
  // Jupiter market-price sync: when the pool's active bin differs from the
  // Jupiter market price bin by more than SYNC_TOLERANCE_BINS, call the
  // pool's goToABin (permissionless sync-with-market) to snap it back.
  jupiterSyncEnabled: num("JUPITER_SYNC_ENABLED", 1) === 1,
  syncToleranceBins: num("SYNC_TOLERANCE_BINS", 1),
  maxTxSendRetries: num("MAX_TX_SEND_RETRIES", 3),
};

export function loadWalletKeypair() {
  const p = path.resolve(config.walletJsonPath);
  if (!fs.existsSync(p)) {
    throw new Error(
      `Wallet keypair not found at ${p}\n` +
      `Generate one with: solana-keygen new --no-bip39-passphrase -o ${p}\n` +
      `Fund it with SOL (tx fees + rent) and TBB, then re-run.`
    );
  }
  const secret = JSON.parse(fs.readFileSync(p, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}
