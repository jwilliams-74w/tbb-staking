#!/usr/bin/env node
// One-shot / manual full refresh of the on-chain sweep cache
// (bot/logs/chain-sweeps.json). The dashboard refreshes this cache in the
// background every 15 min on its own; run this only to force an immediate
// full scan (e.g. first deployment, or after a cache wipe).
import { refreshChainSweeps, dailySweptMerged, sumSweptMerged } from "../src/sweeps.mjs";
import { loadWalletKeypair, config } from "../src/config.mjs";

const wallet = loadWalletKeypair();
console.log("scanning chain for bot->treasury sweeps…");
await refreshChainSweeps(wallet.publicKey.toBase58(), config.rpcUrl);
const days = [...dailySweptMerged()].map(([d, l]) => [d, Number(l) / 1e9]);
console.log("merged days:", days.length);
console.log("merged all-time total SOL:", (Number(sumSweptMerged()) / 1e9).toFixed(9));
const last7 = days.filter(([d]) => Date.parse(d + "T23:59:59") >= Date.now() - 7 * 86400e3);
console.log("last-7-days SOL:", last7.reduce((a, [, v]) => a + v, 0).toFixed(9));
for (const [d, v] of last7) console.log(" ", d, v.toFixed(4), "SOL");
