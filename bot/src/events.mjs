// TBB DLMM Bot — persistent event log (JSONL) for the dashboard
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVENTS_PATH = path.resolve(__dirname, "../logs/events.jsonl");

export function appendEvent(event) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n";
  fs.mkdirSync(path.dirname(EVENTS_PATH), { recursive: true });
  fs.appendFileSync(EVENTS_PATH, line);
}

export function readEvents(limit = 100) {
  try {
    const lines = fs.readFileSync(EVENTS_PATH, "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

// Cycle stats over the ENTIRE log: a completed cycle = each harvest event;
// a WIN = the position accrued SOL-side value (solSide > 0 or feeSOL > 0).
// readEvents(limit) is a trailing window — cycle stats computed from it
// silently reset as old harvests scroll out, so scan the full file.
export function summarizeCycles() {
  try {
    const text = fs.readFileSync(EVENTS_PATH, "utf8");
    let completed = 0n;
    let won = 0n;
    for (const line of text.split("\n")) {
      if (!line.includes('"type":"harvest"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type !== "harvest") continue;
        completed += 1n;
        if (BigInt(e.solSide || "0") > 0n || BigInt(e.feeSOL || "0") > 0n) won += 1n;
      } catch { /* skip malformed line */ }
    }
    return { completed, won };
  } catch {
    return { completed: 0n, won: 0n };
  }
}

// Cumulative SOL swept to the fee destination over the ENTIRE log.
// readEvents(limit) is a trailing window used for the activity feed; the
// "earned" total must span the whole history or it silently shrinks as
// old sweep events scroll out of the window.
export function sumSweptLamports() {
  try {
    const text = fs.readFileSync(EVENTS_PATH, "utf8");
    let total = 0n;
    for (const line of text.split("\n")) {
      if (!line.includes('"type":"sweep"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type === "sweep") total += BigInt(e.lamports || "0");
      } catch { /* skip malformed line */ }
    }
    return total;
  } catch {
    return 0n;
  }
}

// Full-history earnings breakdown. The SOL that lands in the treasury is a
// MIX of two very different things:
//   * feeSOL — actual LP fees earned from trades crossing our bins
//   * solSide — TBB PRINCIPAL converted to SOL (ladder sales / disposition)
// Reporting the sweep total as "SOL earned" conflates them (it was ~99%
// disposition during the Dec 2 pump). This scans the FULL event log and
// splits them, so the dashboard can show both honestly.
// Returns { feeSOL, feeTBB, solSide } as BigInt lamports / raw TBB units.
export function sumEarnings() {
  const out = { feeSOL: 0n, feeTBB: 0n, solSide: 0n, harvests: 0n };
  try {
    const text = fs.readFileSync(EVENTS_PATH, "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes('"type":"harvest"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type !== "harvest") continue;
        out.harvests += 1n;
        out.feeSOL += BigInt(e.feeSOL || "0");
        out.feeTBB += BigInt(e.feeTBB || "0");
        out.solSide += BigInt(e.solSide || "0");
      } catch { /* skip malformed line */ }
    }
  } catch { /* no events yet */ }
  return out;
}

// Day-by-day SWEEP totals (LOCAL-timezone days), full-log scan:
//   { "2026-12-24": sweptLamports, ... }
// This is what actually LANDED in the treasury wallet per day — the sum of
// sweep events (fees + TBB-sale proceeds mixed, as swept). Uses the machine's
// local timezone (the dashboard user's) so "today" matches what they see.
export function dailySweptLamports() {
  const days = new Map();
  try {
    const text = fs.readFileSync(EVENTS_PATH, "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes('"type":"sweep"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type !== "sweep") continue;
        const day = new Date(e.ts).toLocaleDateString("en-CA"); // YYYY-MM-DD, local tz
        days.set(day, (days.get(day) ?? 0n) + BigInt(e.lamports || "0"));
      } catch { /* skip malformed line */ }
    }
  } catch { /* no events file */ }
  return days;
}

// Day-by-day earned-fee history for the whole log (UTC days):
//   { "2026-12-02": { feeSOL, feeTBB, solSide }, ... }
// Fees earned per day = feeSOL claimed by harvests that day (+feeTBB).
// solSide tracks principal converted that day (context, not "earnings").
export function dailyEarnings() {
  const days = new Map();
  try {
    const text = fs.readFileSync(EVENTS_PATH, "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes('"type":"harvest"')) continue;
      try {
        const e = JSON.parse(line);
        if (e?.type !== "harvest") continue;
        const day = String(e.ts).slice(0, 10);
        let d = days.get(day);
        if (!d) { d = { feeSOL: 0n, feeTBB: 0n, solSide: 0n }; days.set(day, d); }
        d.feeSOL += BigInt(e.feeSOL || "0");
        d.feeTBB += BigInt(e.feeTBB || "0");
        d.solSide += BigInt(e.solSide || "0");
      } catch { /* skip malformed line */ }
    }
  } catch { /* no events yet */ }
  return days;
}
