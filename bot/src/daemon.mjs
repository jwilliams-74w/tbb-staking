#!/usr/bin/env node
// TBB DLMM Bot — daemon: poll pool/position state and act per strategy
// Also serves the read-only dashboard (default http://localhost:8788).
import { loadWalletKeypair } from "./config.mjs";
import { getConnection, getPool, snapshot } from "./lib.mjs";
import { runCycle } from "./cycle.mjs";
import { config } from "./config.mjs";

const conn = getConnection();
const wallet = loadWalletKeypair();
const dlmm = await getPool(conn);

// start the dashboard server (read-only, never signs) unless disabled
if (!process.env.DASHBOARD_DISABLE) {
  try {
    await import("./dashboard.mjs");
  } catch (e) {
    console.error(`dashboard failed to start (bot continues): ${e.message}`);
  }
}

console.log(`TBB DLMM bot daemon — wallet ${wallet.publicKey.toBase58()}`);
console.log(`pool ${config.poolAddress} | poll every ${config.pollIntervalSec}s | dryRun=${config.dryRun}`);
console.log(`harvest threshold ${config.harvestFeeThresholdLamports} lamports | re-anchor drift ${config.driftReanchorBins} bins`);

let consecutiveErrors = 0;
const MAX_CONSECUTIVE_ERRORS = 5;

// main loop
while (true) {
  const t0 = Date.now();
  try {
    const snap = await snapshot(conn, dlmm, wallet.publicKey);
    const out = await runCycle(conn, dlmm, wallet, snap);
    consecutiveErrors = 0;
    console.log(`[${new Date().toISOString()}] ${out.action}: ${out.detail}`);
  } catch (e) {
    consecutiveErrors++;
    console.error(`[${new Date().toISOString()}] cycle error (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}): ${e.message}`);
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      console.error("too many consecutive errors — exiting. Check RPC/wallet/pool state.");
      process.exit(1);
    }
  }
  const elapsed = Date.now() - t0;
  const wait = Math.max(0, config.pollIntervalSec * 1000 - elapsed);
  await new Promise(r => setTimeout(r, wait));
}
