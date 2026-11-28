#!/usr/bin/env node
// TBB DLMM Bot — dashboard server
// Serves a live monitoring page at http://localhost:8788 and a JSON API at /api/state
// Read-only: never signs anything. Run alongside the daemon (or standalone).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWalletKeypair } from "./config.mjs";
import { getConnection, getPool, snapshot, fmtTBB, fmtSOL } from "./lib.mjs";
import { readEvents } from "./events.mjs";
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
  // cumulative SOL swept to the fee destination = the "earned" number
  const sweptLamports = events
    .filter(e => e.type === "sweep")
    .reduce((a, e) => a + BigInt(e.lamports || "0"), 0n);

  // win rate: a completed cycle = each harvest event. A cycle is a WIN when
  // the position accrued SOL-side value (traders bought our TBB, paying SOL
  // into the bin, incl. fees) — i.e. solSide > 0 at harvest time.
  const harvests = events.filter(e => e.type === "harvest");
  const wins = harvests.filter(e => BigInt(e.solSide || "0") > 0n
    || BigInt(e.feeSOL || "0") > 0n).length;
  const winPct = harvests.length ? (100 * wins / harvests.length) : null;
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
    winPct,
    cyclesCompleted: harvests.length,
    cyclesWon: wins,
    events,
  };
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
