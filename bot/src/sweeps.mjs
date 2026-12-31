// TBB DLMM Bot — on-chain sweep history (ground truth for "SOL swept to treasury").
//
// WHY THIS EXISTS: events.jsonl only records sweeps since the logger existed
// (2026-11-27). The treasury wallet has on-chain bot->treasury SOL transfers
// going back to the bot's first deployment (2026-10-26) — a month of banked
// SOL the 7-day chart + earned totals silently missed. This module keeps a
// persistent cache of every signature seen on the treasury wallet, decodes
// which ones are SOL transfers FROM the bot wallet, and merges that record
// with events.jsonl (dedup by signature; the chain wins on conflict) so the
// dashboard shows the FULL historical banked SOL, not just the logged slice.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_PATH = path.resolve(__dirname, "../logs/chain-sweeps.json");
const TREASURY = config.feeDestinationWallet;

// Cache shape:
// { updatedAt: ms, scanned: { sig: lamportsString|"0" }, sweeps: [{sig, ts, lamports}] }
// `scanned` records EVERY examined signature (sweeps AND non-sweeps AND failed
// txs as "0") so incremental refreshes never re-fetch a tx we already decoded.
let cache = null;
function loadCache() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  } catch {
    cache = { updatedAt: 0, scanned: {}, sweeps: [] };
  }
  if (!cache.scanned) cache.scanned = {};
  if (!cache.sweeps) cache.sweeps = [];
  return cache;
}
function saveCache() {
  try {
    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
  } catch { /* dashboard must stay up even if the cache write fails */ }
}

async function rpc(method, params, rpcUrl) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
      const json = await res.json();
      if (json.result !== undefined) return json.result;
      const msg = String(json.error?.message || "");
      if (/429|rate|overload/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      return null;
    } catch {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  return null;
}

// Sum of lamports transferred BOT -> TREASURY inside one parsed transaction.
// The source MUST be the bot wallet: the treasury address also receives
// non-sweep funds (Mayan bridge proceeds, personal transfers) that must never
// count as banked LP income.
function sweepLamportsFromTx(tx, botWallet) {
  let got = 0n;
  const walk = (list) => {
    for (const ix of list || []) {
      const p = ix.parsed;
      if (!p) continue;
      if (p.type === "transfer" && p.info?.destination === TREASURY && p.info?.source === botWallet) {
        got += BigInt(p.info.lamports || "0");
      }
    }
  };
  if (!tx?.transaction) return 0n;
  walk(tx.transaction.message.instructions);
  for (const inner of tx.meta?.innerInstructions || []) walk(inner.instructions);
  return got;
}

let refreshing = false;
// 12/30/26 incident cap: an earlier version re-decoded the ENTIRE treasury sig
// history every refresh because the cache was only saved on full success (and the
// rpcUrl arg was dropped, so it never completed at all) — ~3.8M Helius
// "Preprocessed Transactions" credits/day burned until the plan quota died.
// Rules now: (1) rpcUrl is passed to every call, (2) progress saves
// incrementally AND in `finally` so a partial failure never restarts the scan,
// (3) at most MAX_NEW_PER_REFRESH new tx decodes per 15-min refresh, (4) three
// consecutive fetch failures abort the pass (retry next refresh).
const MAX_NEW_PER_REFRESH = 200;
export async function refreshChainSweeps(botWallet, rpcUrl) {
  if (refreshing) return;
  refreshing = true;
  try {
    const c = loadCache();
    const sigs = await rpc("getSignaturesForAddress", [TREASURY, { limit: 1000 }], rpcUrl);
    if (!Array.isArray(sigs)) return;
    let decoded = 0;
    let misses = 0;
    for (const s of sigs) {
      if (s.err) { c.scanned[s.signature] = "0"; continue; } // failed tx never banked
      if (c.scanned[s.signature] !== undefined) continue;   // already decoded
      if (decoded >= MAX_NEW_PER_REFRESH) break; // cold-start backfill spreads across refreshes
      const tx = await rpc("getTransaction", [s.signature, { maxSupportedTransactionVersion: 1, encoding: "jsonParsed" }], rpcUrl);
      if (!tx) { // RPC failing (429/quota) — keep decoded progress, retry next refresh
        if (++misses >= 3) break;
        continue;
      }
      misses = 0;
      decoded++;
      const lam = sweepLamportsFromTx(tx, botWallet);
      c.scanned[s.signature] = lam.toString();
      if (lam > 0n) c.sweeps.push({ sig: s.signature, ts: (s.blockTime || 0) * 1000, lamports: lam.toString() });
      // persist progress as we go — a crash mid-scan must never redo earlier sigs
      if (decoded % 50 === 0) saveCache();
      // gentle pacing: this runs concurrently with the trading cycle's own RPC
      // traffic — at 50ms it hit ~20 RPS and starved the cycle into 429s (crashed
      // the daemon 12/30). 300ms ≈ 3.3 RPS; 200 sigs still finish in ~60s.
      await new Promise((r) => setTimeout(r, 300));
    }
    c.updatedAt = Date.now();
  } finally {
    saveCache(); // ALWAYS persist partial progress
    refreshing = false;
  }
}

const REFRESH_EVERY_MS = 15 * 60 * 1000;
let lastKick = 0;
// Fire-and-forget from /api/state: cheap when the cache is fresh; when stale,
// refreshes in the background without blocking the response.
export function kickRefresh(botWallet, rpcUrl) {
  const c = loadCache();
  if (Date.now() - c.updatedAt < REFRESH_EVERY_MS) return;
  if (Date.now() - lastKick < 60_000) return; // don't stack refreshes
  lastKick = Date.now();
  refreshChainSweeps(botWallet, rpcUrl).catch(() => {});
}

function localDay(ms) {
  return new Date(ms).toLocaleDateString("en-CA"); // YYYY-MM-DD, local tz
}

// Merged per-day sweep totals: on-chain bot->treasury transfers (ground truth,
// full history) UNION events.jsonl sweep records, deduped by signature. The
// chain entry wins when both exist (chain amount is what actually landed).
// Returns Map("YYYY-MM-DD" local day -> BigInt lamports).
export function dailySweptMerged() {
  const c = loadCache();
  const bySig = new Map();
  for (const e of c.sweeps) {
    if (!e?.sig || !e.ts) continue;
    bySig.set(e.sig, { ts: e.ts, lamports: BigInt(e.lamports || "0") });
  }
  // log entries whose sig the chain scan hasn't seen yet (e.g. a sweep seconds
  // ago, or a scan gap) — keep them so the chart never loses fresh data
  try {
    const text = fs.readFileSync(path.resolve(__dirname, "../logs/events.jsonl"), "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes('"type":"sweep"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type === "sweep" && e.sig && !bySig.has(e.sig)) {
          bySig.set(e.sig, { ts: Date.parse(e.ts) || 0, lamports: BigInt(e.lamports || "0") });
        }
      } catch { /* skip malformed line */ }
    }
  } catch { /* no events file */ }
  const days = new Map();
  for (const { ts, lamports } of bySig.values()) {
    if (lamports <= 0n || !ts) continue;
    const day = localDay(ts);
    days.set(day, (days.get(day) ?? 0n) + lamports);
  }
  return days;
}

// All-time total banked SOL (lamports) from the merged record.
export function sumSweptMerged() {
  let total = 0n;
  for (const lam of dailySweptMerged().values()) total += lam;
  return total;
}
