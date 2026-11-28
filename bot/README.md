# TBB DLMM LP Bot

Automated single-sided liquidity manager for the **TBB-SOL Meteora DLMM pool**
(`Gc2UacoW7uzE8yYGzvxbNiKV6zHKitNb67a8meZMKsKv`, bin step 100, 1.00% base fee).

## What it does

Deposits **TBB only** (never SOL) into the pool's active bin as sell-side
liquidity. As traders buy TBB, they consume the bin and pay SOL into the
position (trading fees + proceeds). When triggers fire, the bot removes all
liquidity, claims the SOL, and re-deposits the returned TBB at the **new**
current price — keeping the liquidity anchored at market.

```
     ┌──────────────────────────────────────────────────┐
     │  poll (POLL_INTERVAL_SEC)                        │
     │    no position → deposit DEPOSIT_AMOUNT_TBB      │
     │    fees ≥ HARVEST_FEE_THRESHOLD_LAMPORTS  ──┐    │
     │    drift ≥ DRIFT_REANCHOR_BINS            ──┤    │
     │                                          ▼      │
     │  remove 100% + claim SOL fees + close position   │
     │  re-deposit all returned TBB at new active bin   │
     └──────────────────────────────────────────────────┘
```

## Files

| File | Purpose |
| --- | --- |
| `src/config.mjs` | env loading (reads `.env`) |
| `src/meteora.mjs` | SDK loader shim (SDK ESM build is broken; loads CJS build) |
| `src/lib.mjs` | connection, pool handle, snapshot, tx send (dry-run + priority fee + retry) |
| `src/strategy.mjs` | one-sided deposit, harvest & re-anchor, fee claim |
| `src/cycle.mjs` | decision loop (one poll cycle) |
| `src/cli.mjs` | commands: `status` / `deposit` / `harvest` / `rebalance` |
| `src/daemon.mjs` | long-running poll loop |
| `.env` | runtime config (**gitignored**) |
| `.env.example` | template |

## Wallet

Dedicated bot wallet: `7Md3HE1awh7XTwYwN3qnGMeEqUtoDWa7G7MkfjHRWKbN`
Keypair: `../.keys/tbb-lp-wallet.json` (gitignored — **never commit**).

⚠️ **Copy the full 44-char address.** A truncated 43-char copy was previously
funded by mistake (`...HRWKb` without the final `N`); that address is
keyless and the ~1 SOL + 100K TBB sent there are unrecoverable.

## Usage

```bash
cd bot/
npm install

# read-only
npm run status            # pool, position, fees, wallet balances

# one-sided deposit of DEPOSIT_AMOUNT_TBB (or wallet balance if less)
npm run deposit           # dry-run (simulates)
npm run rebalance:dry     # one decision cycle, dry-run

# live actions (sign + send)
npm run rebalance -- --execute
node src/cli.mjs harvest --execute   # force remove→claim→re-anchor now
DRY_RUN=0 node src/daemon.mjs        # live daemon
```

**Dry-run is the default** (`DRY_RUN=1` in `.env`). Nothing signs or sends
unless a command is run with `--execute` or the daemon runs with `DRY_RUN=0`.

## Strategy parameters (`.env`)

| Var | Meaning | Default |
| --- | --- | --- |
| `DEPOSIT_AMOUNT_TBB` | raw units (6 decimals) deposited per cycle | 20,000 TBB = `20000000000` |
| `BINS_ABOVE_ACTIVE` | extra bins above active included in position | `0` (active bin only) |
| `HARVEST_FEE_THRESHOLD_LAMPORTS` | unclaimed-SOL trigger for harvest | `100000` (0.0001 SOL) |
| `DRIFT_REANCHOR_BINS` | active-bin drift trigger for re-anchor | `4` |
| `POLL_INTERVAL_SEC` | daemon poll interval | `300` |
| `PRIORITY_FEE_MICRO_LAMPORTS` | priority fee per tx | `200000` |

## Verified on mainnet (2026-11-27)

- Deposit 20,000 TBB one-sided at active bin −354:
  [`5Hwf...9Q8S`](https://solscan.io/tx/5HwfgV6KSp31Z3jbXW6JM9heqMA3oju2r3xGFao89d588gZ7ZqPApUcELzhtkpqZD4h4m5zm38CRdgfgcJWq9Q8S)
- Remove 100% + claim + close (traders had bought ~2.4K TBB out of the bin →
  position held 17,606 TBB + 0.07 SOL):
  [`5MGR...SGi4`](https://solscan.io/tx/5MGR9FxYp1DBiR6LT4FQMvRUfQH8L7U4UetCpoKUwzizoB3twS95vvpyiicxeQSMx77pCvTErF3YzWbLDzjcSGi4)
  — returned 17,606.22 TBB + 0.1118 SOL (0.069976 SOL swap proceeds/fees + 0.0419 rent) to the wallet.
- Re-deposit 17,606.22 TBB at current price:
  [`59AT...Ku5`](https://solscan.io/tx/59ATgjVCNSYBkqvbnq6MSqBVLSx3hZhq6fcJ6FKYiyHyWfEsWKVsESX9fpA8DqczuVRNR7rJtgqqdmdjNtnXPKu5)

## Notes & gotchas

- **RPC**: uses the server-side Helius key from `RUNBOOK.md` (never expose
  publicly). Set `RPC_URL` in `bot/.env`.
- **Token-2022**: TBB is a Token-2022 mint — the SDK handles it, but any
  manual ATA math must use the Token-2022 program ID
  (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`), imported from
  `@solana/spl-token`, never hardcoded from memory.
- **SDK ESM bug**: `@meteora-ag/dlmm@1.9.14`'s ESM build has a broken
  directory import; `src/meteora.mjs` loads the CJS build via `createRequire`.
  Remove the shim if a future SDK version fixes it.
- **Dry-run re-anchor**: in dry-run the remove step only *simulates*, so the
  TBB never actually returns to the wallet; the follow-on re-deposit is
  skipped with an explanatory log. This is expected.
- **daemon safety**: `DRY_RUN=1` makes the daemon observe and log only.
  Set `DRY_RUN=0` to let it act.
