# TBB Staking — Current State & Runbook (updated 2026-09-12, MAINNET LIVE)

## AUDIT (Accretion, A26ART1) — ✅ COMPLETE, FINAL SIGN-OFF 9/12/26
- Findings repo: https://github.com/accretion-xyz/2026-artemis-capital-llc-audit-A26ART1/issues
- ALL findings remediated AND fix-reviewed. #3 follow-up (event bookkeeping, eee0083) approved by brymko ("LGTM now") 9/12; issue closed. Only meta tracker issues remain open.
- Accretion recommendation implemented: demo tier REMOVED from DEFAULT_TIERS for mainnet (slot 5 now mirrors 12-month tier). Frontend hides tier 5 unless NEXT_PUBLIC_SHOW_DEMO_TIER=1.

## MAINNET — 🟢 LIVE (deployed 9/12/26)
- Program `4KgvDmEjPJNtbiVhnZ9Cf1i1vgeZdKrCNKhHVTNTkLWT` deployed (binary 1c3a6e9f…); pool `67bWpBwiiEdgP78ASpAPg6Next2Gtdycu1GFumRLs1Xw`, treasury `JGCQDHSSDZvoACsvSeh46c1BQ43tEoa3kp5bbSW9eW1` = 5,000,000 TBB (init tx 42zvBuUss2…AzW85). Real mint 42cX…pump passed init validation. Tiers verified on-chain: 30d/5% 90d/8% 180d/12% 365d/18% ×2, NO demo tier.
- UPGRADE AUTHORITY = Jason's Trezor `5tXbZm8pq7wne5cQaSWvWhtF8MvCjxSyfBNB89bqJe3m` (verified on-chain; program effectively immutable — CLI can't sign w/ Trezor). Pool authority (set_tiers/fund_treasury/withdraw_surplus) = deploy wallet GsFn… (keep keypair safe; cannot touch principal or promised interest).
- Frontend: tbb-staking-going-parabolic.vercel.app on Helius RPC (key in NEXT_PUBLIC — add domain allowlist in Helius dashboard as traffic grows). Faucet gated off mainnet (UI + API 403, commit 6371adb).
- CANARY VERIFIED 9/12: Jason staked 1,000 TBB tier 0 (stake #2715193587295721703) — interest exact (4.109589), pool totals == Σ stakes, treasury solvent. verify-integrity.mjs takes PROGRAM_ID/TBB_MINT/RPC_URL env for mainnet runs.
- CLEARED TO ANNOUNCE.
- CUSTOM DOMAIN: stakethebull.xyz bought via Vercel 9/12 ($13/yr, renews 9/2027), assigned to project tbb-staking. DNS propagation pending at last check (watcher script /tmp/watch_domain.sh) — promote https://stakethebull.xyz once resolving; vercel.app URL stays as fallback.
- RPC: **12/30/26 OUTAGE+INCIDENT, both resolved same day.** (a) Helius credits exhausted 6:40 AM Dec 30 (429 "max usage reached" account-wide) — spike burned 25% overnight; cause = the bot's NEW untracked chain-sweeps feature (bot/src/sweeps.mjs, added 12/29, never committed): its rpc() calls dropped the rpcUrl arg (fetch(undefined) → always fail) and the cache saved only on full success, so dashboard re-scans + a manual full treasury-sig decode burned ~3.8M "Preprocessed Transactions" credits/day. FIXED: rpcUrl passed everywhere, cache saves incrementally + in finally, 200-decode cap per refresh (commit e788e9e). (b) Jason added the paid Helius plan Dec 30 evening → everything restored to Helius: frontend NEXT_PUBLIC_RPC_URL back to keyless Secure RPC URL `https://maud-njww5y-fast-mainnet.helius-rpc.com`, watchdog back on server key. Public-RPC stopgap used during the outage: `https://api.mainnet-beta.solana.com` (supports indexed methods; REJECTS `Origin` headers). Server-side key a71061a4-… ("Scorpionripple") — bot/daemon/cron use only, NEVER in frontend env. If abused: rotate in dashboard, update ~/.hermes/scripts/tbb_treasury_watchdog.py. NOTE: 12/29 bot dashboard feature set (config/cycle/dashboard/events/strategy.mjs + sweeps.mjs) is still UNCOMMITTED in the working tree — sweeps.mjs only was committed 12/30.
- Homepage shows live pool stats (PoolStats.tsx: total TBB staked + stake count, 30s refresh, reads pool account directly).
- All scripts accept PROGRAM_ID env override (default remains devnet GWdC…).

## LIVE ON DEVNET (public network) — regression environment
- #13: stake now requires (available - interest) >= 1 base unit post-reservation — treasury can never settle to zero. Test: issue13-reserve-test.mjs (fresh ledger, 4/4). Devnet in-place upgrade queued on faucet cron (needs ~2.3 SOL buffer).
- Key program changes: full-vault sweep on unstake; mint validated at init (no freeze auth / fee / hook / permanent delegate / close auth); treasury seeded ≥1 unit at init and floor kept by withdraw_surplus; stake PDA seeded by caller-random stake_id; interest>0 required; init gated to program upgrade authority (pass program + programdata accounts); tiers live in Pool state w/ set_tiers + scheduled cutover
- stake ix args now (amount: u64, tier: u8, stake_id: u64); initialize_pool takes (initial_funding: u64) + funder_ata + program + programdata accounts
- Test suites: e2e, lifecycle, adversarial (12), audit-regression-test.mjs (7), hostile-mint-test.mjs (6 — needs FRESH ledger, no pool)

## MAINNET (reserved, NOT deployed)
- Program ID: `4KgvDmEjPJNtbiVhnZ9Cf1i1vgeZdKrCNKhHVTNTkLWT` — keypair at program/target/deploy/tbb_staking-mainnet-keypair.json (gitignored) + NAS backup /Volumes/Ai-Vault/Documents/TBB/staking-keys/. Given to Accretion 9/10 for the report.
- Frontend PROGRAM_ID now env-driven: NEXT_PUBLIC_PROGRAM_ID (falls back to devnet GWdC…). Mainnet cutover = set env var in Vercel + swap declare_id! + rebuild + deploy.

## LIVE ON DEVNET (public network) — primary environment
- Program: `GWdCWaDbCJfBNzND3K4f8JMRCcv16sWSSapmp8cf1Khk` (audited build; old 4GgJ… program closed, rent reclaimed)
- **Public frontend: https://tbb-staking-going-parabolic.vercel.app** (Vercel, project tbb-staking, team going-parabolic)
- Devnet test mint: `8vNYqyPKx1Rr9919c2Fa4RsbRB2PhxwcctCi5yrebDL3`
- Pool: `HpasThWQReRyKDi46DJz61scgvLG7HC8M3RkgqrEsfo` | Treasury: `B1h7kkukCEASkLQ3WQwZz4s9rX6C5fvivH62eQeVhMog` (10M+1 test TBB)
- GitHub (PUBLIC): https://github.com/jwilliams-74w/tbb-staking (gh CLI authed as jwilliams-74w)
- frontend/.env.local → devnet; localnet config preserved in frontend/.env.localnet.bak

## LOCAL VALIDATOR (still available for dev)
- Validator: `solana-test-validator --ledger /tmp/tbb-ledger` (background)
- Frontend: `npm run dev` in frontend/ → http://localhost:3000 (uses whatever .env.local points at)
- Local mint/pool state intact on the ledger; to use it, swap .env.localnet.bak back in
- Deploy wallet: ~/.config/solana/id.json = GsFnpyNUEny2L7KEfUiN8QtpU29eDJPEZuq3XMFH7yWv (~3.3 devnet SOL left)

## Proven by tests (scripts in frontend/scripts/)
- setup-local.mjs — mint + pool init + treasury funding
- e2e-test.mjs — stake → vault verified, interest math exact
- lifecycle-test.mjs — stake → early-unstake REJECTED → unlock → principal+interest paid → account closed
- fund-wallet.mjs <ADDR> [TBB] — fund a Phantom wallet with 5 SOL + test TBB
- adversarial-test.mjs — 12-case attack suite (2026-09-01, ALL PASS): zero amount, invalid tiers (5/255), over-balance stake, treasury-underfund guard, cross-wallet theft, foreign-ATA payout redirect, early unstake, exact payout math, double unstake, pool accounting restore, non-authority fund_treasury
- verify-integrity.mjs — audits every live stake's interest vs formula, checks Pool totals == Σ stakes, treasury solvency; auto-unstakes unlocked demo-tier leftovers
- withdraw-surplus-test.mjs — withdraw_surplus instruction (2026-09-01, 6/6 PASS): authority-only, capped at treasury minus promised interest (staker rewards untouchable), exact balance moves, round-trip refund

## Restart after reboot
```bash
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$PATH"
solana-test-validator --ledger /tmp/tbb-ledger &   # keeps prior state if ledger dir intact
cd ~/tbb-staking/frontend && npm run dev &
# If ledger was wiped: redeploy + re-setup:
cd ~/tbb-staking/program && solana program deploy target/deploy/tbb_staking.so --program-id target/deploy/tbb_staking-keypair.json --url localhost
cd ../frontend && node scripts/setup-local.mjs && restart dev server
```

## Phantom demo flow
1. Phantom → Settings → Developer Settings → Testnet Mode ON → network: Localhost
2. `node scripts/fund-wallet.mjs <PHANTOM_ADDR>` (5 SOL + 1M test TBB)
3. localhost:3000 → Connect → pick ⚡ 2-Min Demo tier → Stake → watch countdown → claim

## Going to DEVNET (when faucet cooperates — resets every 8h)
```bash
solana config set --url devnet
solana airdrop 2   # need ~3 SOL total for deploy
cd ~/tbb-staking/program && solana program deploy target/deploy/tbb_staking.so --program-id target/deploy/tbb_staking-keypair.json
cd ../frontend && node scripts/setup-local.mjs   # edit RPC const to devnet first
# set NEXT_PUBLIC_RPC_URL=https://api.devnet.solana.com in .env.local
```

## Going to MAINNET (checklist — DO NOT skip)
1. **Replace demo tier via `set_tiers`** (authority-only, scheduled cutover) — no program upgrade needed; also update frontend TIERS
2. Point TBB_MINT at the real mint 42cXQvAAr7hcPBPWAS4ocVtDyeJ4Fa6gRR2uG4gppump (remove NEXT_PUBLIC_TBB_MINT override). NOTE: initialize_pool now REJECTS mints with freeze authority or fee/hook/permanent-delegate/close extensions — real TBB (plain pump.fun SPL) passes. Init requires the upgrade-authority wallet + initial_funding ≥ 1 unit.
3. Professional audit of the program (real money — non-negotiable)
4. Deploy costs ~2.5 SOL; keep upgrade authority on a hardware wallet or multisig
5. Fund treasury with real TBB via fund_treasury (dev-only instruction, checked on-chain)
6. Consider making the pool authority a multisig

## Toolchain landmines solved (see git history / Hermes skill)
- Anchor 0.30.1 + Solana 1.18.17 toolchain on macOS ARM, rustc-1.75-era Cargo.lock:
  ~45 crates pinned to pre-edition2024 versions; lockfile must be generated with
  ~/.cache/solana/v1.41/platform-tools/rust/bin/cargo (not system cargo)
- anchor build must run with `--no-idl` (IDL gen breaks on modern host rustc); frontend
  uses hand-rolled instruction encoding in src/lib/staking.ts (discriminator = sha256("global:<name>")[0..8])
- Anchor contexts with 2 init accounts blow the 4KB SBF stack → Box<> every account
- solana-test-validator on macOS: use --ledger /tmp/... (AppleDouble files corrupt genesis in home dir)
