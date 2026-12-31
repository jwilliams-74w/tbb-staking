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
import { readEvents, summarizeCycles, sumEarnings, dailyEarnings } from "./events.mjs";
import { dailySweptMerged, sumSweptMerged, kickRefresh } from "./sweeps.mjs";
import { claimableFeeSOL, claimableFeeTBB, positionTBB, positionSOL } from "./strategy.mjs";
import { POOL } from "./lib.mjs";

// cached SOL/USD price for the "cash value" card (5-min TTL; the dashboard
// refetches /api/state every 10s, so without caching every UI poll would hit
// the Jupiter price API too — and a Jupiter outage must not block state)
let solUsdCache = { price: null, ts: 0 };
async function fetchSolUsd() {
  if (solUsdCache.price !== null && Date.now() - solUsdCache.ts < 300_000) {
    return solUsdCache.price;
  }
  try {
    const res = await fetch(
      "https://lite-api.jup.ag/price/v3?ids=" + POOL.solMint,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!res.ok) return solUsdCache.price; // keep stale price on failure
    const data = await res.json();
    const usd = Number(data?.[POOL.solMint]?.usdPrice);
    if (!usd || !Number.isFinite(usd)) return solUsdCache.price;
    solUsdCache = { price: usd, ts: Date.now() };
    return usd;
  } catch {
    return solUsdCache.price; // null until first success; stale-but-old after
  }
}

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
  // SOL/USD for the cash-value card (cached, non-blocking on failure)
  const solUsd = await fetchSolUsd();
  // cumulative SOL swept to the fee destination over the FULL history, from
  // the MERGED record: on-chain bot->treasury transfers (ground truth, reaches
  // back before the event logger existed) + events.jsonl (fresh sweeps the
  // background chain scan hasn't picked up yet), deduped by signature.
  const sweptLamports = sumSweptMerged();
  // keep the on-chain sweep cache warm (fire-and-forget, non-blocking)
  kickRefresh(wallet.publicKey.toBase58(), config.rpcUrl);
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
    // SOL/USD for the cash-value card; totalEarnedUsd = (fees + TBB sold) × SOL/USD
    solUsd,
    totalEarnedLamports: (earnings.feeSOL + earnings.solSide).toString(),
    harvestCount: Number(earnings.harvests),
    dailyEarnings: Object.fromEntries([...dailyEarnings()].map(([day, d]) => [day, {
      feeSOL: d.feeSOL.toString(),
      feeTBB: d.feeTBB.toString(),
      solSide: d.solSide.toString(),
    }])),
    // daily income actually SWEPT to treasury per local-timezone day.
    // Also pre-sums the last-7-days window server-side so the frontend only
    // formats (never hand-sums raw lamports — past raw-unit display bugs).
    dailySwept: Object.fromEntries([...dailySweptMerged()].map(([day, lam]) => [day, lam.toString()])),
    sweptLast7Days: (() => {
      let total = 0n;
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      for (const [day, lam] of dailySweptMerged()) {
        if (Date.parse(day + "T23:59:59") >= cutoff) total += lam;
      }
      return total.toString();
    })(),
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
    // static assets from public/ (dashboard mascot etc.) — read-only, no traversal
    if (url.pathname.startsWith("/tbb-bull.png") || url.pathname.startsWith("/tbb-beach.png") || url.pathname.startsWith("/tbb-pole.png") || url.pathname.startsWith("/tbb-btc.png") || url.pathname.startsWith("/tbb-vi.png") || url.pathname.startsWith("/tbb-wizard.png") || url.pathname.startsWith("/tbb-police.png") || url.pathname.startsWith("/tbb-chopper.png")) {
      const file = url.pathname.startsWith("/tbb-beach") ? "tbb-beach.png"
        : url.pathname.startsWith("/tbb-pole") ? "tbb-pole.png"
        : url.pathname.startsWith("/tbb-btc") ? "tbb-btc.png"
        : url.pathname.startsWith("/tbb-vi") ? "tbb-vi.png"
        : url.pathname.startsWith("/tbb-wizard") ? "tbb-wizard.png"
        : url.pathname.startsWith("/tbb-police") ? "tbb-police.png"
        : url.pathname.startsWith("/tbb-chopper") ? "tbb-chopper.png" : "tbb-bull.png";
      const png = fs.readFileSync(path.resolve(__dirname, "../public", file));
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-cache" });
      res.end(png);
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
