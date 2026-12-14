#!/usr/bin/env node
// TBB DLMM Bot — dashboard server
// Serves a live monitoring page at http://localhost:8788 and a JSON API at /api/state
// Read-only: never signs anything. Run alongside the daemon (or standalone).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWalletKeypair } from "./config.mjs";
import { config } from "./config.mjs";
import { getConnection, getPool, snapshot, fmtTBB, fmtSOL } from "./lib.mjs";
import { readEvents, sumSweptLamports, summarizeCycles, sumEarnings, dailyEarnings } from "./events.mjs";
import { claimableFeeSOL, claimableFeeTBB, positionTBB, positionSOL } from "./strategy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DASHBOARD_PORT || 8788);

const conn = getConnection();
const wallet = loadWalletKeypair();
const dlmm = await getPool(conn);

// cached state, refreshed on demand
let lastState = null;
let lastFetched = 0;

async function getState(force = false) {
  if (!force && lastState && Date.now() - lastFetched < 10_000) return lastState;
  const snap = await snapshot(conn, dlmm, wallet.publicKey);
  const events = readEvents(200);
  // cumulative SOL swept to the fee destination over the FULL history
  // (readEvents(200) is a trailing window — sweeps older than the window
  // would be lost, shrinking the "earned" total)
  const sweptLamports = sumSweptLamports();
  // TRUE earnings split (full history): LP fees vs TBB principal converted
  // to SOL. sweptSOL alone conflates them (was ~99% disposition in the Dec 2
  // pump); these two give the honest picture.
  const earnings = sumEarnings();

  // win rate: a completed cycle = each harvest event. A cycle is a WIN when
  // the position accrued SOL-side value (traders bought our TBB, paying SOL
  // into the bin, incl. fees) — i.e. solSide > 0 at harvest time.
  // Stats span the FULL event history, not the trailing 200-event window.
  const cycleStats = summarizeCycles();
  const harvests = cycleStats.completed;
  const wins = cycleStats.won;
  const winPct = harvests > 0n ? (100 * Number(wins) / Number(harvests)) : null;
  lastState = {
    ts: new Date().toISOString(),
    wallet: wallet.publicKey.toBase58(),
    pool: dlmm.pubkey.toBase58(),
    activeBinId: snap.activeBinId,
    price: snap.activeBinPrice,
    binStep: snap.poolBinStep,
    // NOTE: everything must be JSON-serializable — stringify all BigInts
    walletSOL: String(snap.solLamports),
    walletTBB: String(snap.tbbRaw),
    // aggregate across ALL positions (wide ranges use 2+)
    positions: snap.allPositions.map(p => ({
      address: p.publicKey.toBase58(),
      lowerBinId: p.positionData.lowerBinId,
      upperBinId: p.positionData.upperBinId,
      tbb: positionTBB(p).toString(),
      solSide: positionSOL(p).toString(),
      feeSOL: claimableFeeSOL(p).toString(),
      feeTBB: claimableFeeTBB(p).toString(),
    })),
    position: snap.allPositions[0] ? {
      address: snap.allPositions[0].publicKey.toBase58(),
      lowerBinId: snap.allPositions[0].positionData.lowerBinId,
      upperBinId: snap.allPositions[0].positionData.upperBinId,
      tbb: snap.allPositions.reduce((a, p) => a + BigInt(p.positionData.totalXAmount ?? "0"), 0n).toString(),
      solSide: snap.allPositions.reduce((a, p) => a + BigInt(p.positionData.totalYAmount ?? "0"), 0n).toString(),
      feeSOL: snap.allPositions.reduce((a, p) => a + claimableFeeSOL(p), 0n).toString(),
      feeTBB: snap.allPositions.reduce((a, p) => a + claimableFeeTBB(p), 0n).toString(),
    } : null,
    sweptSOL: sweptLamports.toString(),
    // earnings split over FULL history (raw lamports / raw TBB, 6 decimals)
    feeSOLTotal: earnings.feeSOL.toString(),
    feeTBBTotal: earnings.feeTBB.toString(),
    solSideTotal: earnings.solSide.toString(),  // TBB principal converted to SOL
    harvestCount: Number(earnings.harvests),
    dailyEarnings: Object.fromEntries([...dailyEarnings()].map(([day, d]) => [day, {
      feeSOL: d.feeSOL.toString(),
      feeTBB: d.feeTBB.toString(),
      solSide: d.solSide.toString(),
    }])),
    // sweep countdown inputs (from config, mirrored for the UI)
    sweepThresholdLamports: config.sweepThresholdLamports.toString(),
    solReserveLamports: config.solReserveLamports.toString(),
    feeDestination: config.feeDestinationWallet,
    sweepableNow: null, // filled below
    winPct,
    cyclesCompleted: Number(harvests),
    cyclesWon: Number(wins),
    events,
  };
  // sweep countdown: how close the wallet is to the next sweep.
  // The bot sweeps when wallet SOL + claimable fees >= SWEEP_THRESHOLD_LAMPORTS
  // (checked once per POLL_INTERVAL_SEC poll), so the countdown is fee-side.
  const walletPlusFees = BigInt(snap.solLamports)
    + snap.allPositions.reduce((a, p) => a + claimableFeeSOL(p), 0n);
  lastState.sweepableNow = walletPlusFees.toString();
  lastFetched = Date.now();
  return lastState;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === "/api/state") {
      const state = await getState(url.searchParams.get("force") === "1");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(state));
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const html = fs.readFileSync(path.resolve(__dirname, "../public/index.html"));
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  } catch (e) {
    // headers may already be sent (e.g. serialize error mid-response) — never re-send them
    const body = JSON.stringify({ error: String(e) });
    if (res.headersSent) {
      res.end(body);
    } else {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(body);
    }
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`TBB DLMM dashboard: http://localhost:${PORT}  (wallet ${wallet.publicKey.toBase58()})`);
});
