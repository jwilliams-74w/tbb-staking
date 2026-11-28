// Hand-rolled Anchor instruction encoding for tbb_staking (IDL-free).
import { Connection, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';

export const PROGRAM_ID = new PublicKey(process.env.NEXT_PUBLIC_PROGRAM_ID || 'GWdCWaDbCJfBNzND3K4f8JMRCcv16sWSSapmp8cf1Khk');
export const TBB_MINT = new PublicKey(process.env.NEXT_PUBLIC_TBB_MINT || '42cXQvAAr7hcPBPWAS4ocVtDyeJ4Fa6gRR2uG4gppump');

const ALL_TIERS = [
  { name: '1 Month', days: 30, seconds: 30 * 86400, aprBps: 500 },
  { name: '3 Months', days: 90, seconds: 90 * 86400, aprBps: 800 },
  { name: '6 Months', days: 180, seconds: 180 * 86400, aprBps: 1200 },
  { name: '12 Months', days: 365, seconds: 365 * 86400, aprBps: 1800 },
  { name: '⚡ 2-Min Demo', days: 0, seconds: 120, aprBps: 1800 },
];

// The 2-min demo tier exists only on devnet/local pools (mainnet slot 5
// mirrors the 12-month tier — removed per Accretion audit recommendation).
// Show it only when explicitly enabled for a dev environment.
export const TIERS = process.env.NEXT_PUBLIC_SHOW_DEMO_TIER === '1'
  ? ALL_TIERS
  : ALL_TIERS.slice(0, 4);

// sha256('global:<name>')[0..8] — precomputed in Node (crypto not available in browser sync):
// stake: computed below via subtle crypto at call time; we cache after first use.
const DISCRIMINATORS: Record<string, Uint8Array> = {};

async function disc(name: string): Promise<Uint8Array> {
  if (DISCRIMINATORS[name]) return DISCRIMINATORS[name];
  const data = new TextEncoder().encode(`global:${name}`);
  const hash = await crypto.subtle.digest('SHA-256', data.buffer as ArrayBuffer);
  const d = new Uint8Array(hash).slice(0, 8);
  DISCRIMINATORS[name] = d;
  return d;
}

export function getPoolPDA() {
  return PublicKey.findProgramAddressSync([Buffer.from('pool')], PROGRAM_ID)[0];
}
export function getTreasuryPDA() {
  return PublicKey.findProgramAddressSync([Buffer.from('treasury')], PROGRAM_ID)[0];
}
// Audit A26ART1 #9: stake PDA is seeded by a caller-chosen stake_id (random u64),
// not the shared pool.total_stakes counter — concurrent stakes can't collide.
export function getStakePDA(pool: PublicKey, staker: PublicKey, stakeId: bigint) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(stakeId);
  return PublicKey.findProgramAddressSync([Buffer.from('stake'), pool.toBuffer(), staker.toBuffer(), b], PROGRAM_ID)[0];
}

/** Random u64 stake id (collision odds negligible; program rejects an existing PDA anyway). */
export function randomStakeId(): bigint {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return new DataView(bytes.buffer).getBigUint64(0, true);
}
export function getVaultPDA(stakeAccount: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from('vault'), stakeAccount.toBuffer()], PROGRAM_ID)[0];
}

export function computeInterest(amountUi: number, aprBps: number, lockSeconds: number): number {
  const SECONDS_PER_YEAR = 31_536_000n;
  const principal = BigInt(Math.floor(amountUi * 1e6));
  const interest = (principal * BigInt(aprBps) * BigInt(lockSeconds)) / (10_000n * SECONDS_PER_YEAR);
  return Number(interest) / 1e6;
}

/** Read pool.total_stakes (u64 at offset 8+32+32+32+8+8 = 120) */
export async function fetchPoolTotalStakes(conn: Connection): Promise<bigint> {
  const info = await conn.getAccountInfo(getPoolPDA());
  if (!info) throw new Error('Pool not initialized');
  // Pool: disc(8) authority(32) mint(32) treasury(32) total_staked(8) total_promised_interest(8) total_stakes(8) bump(1)
  return info.data.readBigUInt64LE(8 + 32 + 32 + 32 + 8 + 8);
}

/** Live pool stats straight from chain state (single account read). */
export async function fetchPoolStats(conn: Connection): Promise<{
  totalStakedUi: number;      // TBB currently locked across all vaults
  totalPromisedUi: number;    // interest promised to open stakes
  totalStakes: number;        // lifetime stake count
}> {
  const info = await conn.getAccountInfo(getPoolPDA());
  if (!info) throw new Error('Pool not initialized');
  const base = 8 + 32 + 32 + 32; // disc + authority + mint + treasury
  return {
    totalStakedUi: Number(info.data.readBigUInt64LE(base)) / 1e6,
    totalPromisedUi: Number(info.data.readBigUInt64LE(base + 8)) / 1e6,
    totalStakes: Number(info.data.readBigUInt64LE(base + 16)),
  };
}

export async function buildStakeTx(conn: Connection, staker: PublicKey, amountUi: number, tier: number): Promise<Transaction> {
  const pool = getPoolPDA();
  const treasury = getTreasuryPDA();
  const stakeId = randomStakeId();
  const stakeAccount = getStakePDA(pool, staker, stakeId);
  const vault = getVaultPDA(stakeAccount);
  const stakerAta = getAssociatedTokenAddressSync(TBB_MINT, staker, false, TOKEN_2022_PROGRAM_ID);

  const amount = BigInt(Math.floor(amountUi * 1e6));
  const d = await disc('stake');
  const data = Buffer.alloc(8 + 8 + 1 + 8);
  Buffer.from(d).copy(data, 0);
  data.writeBigUInt64LE(amount, 8);
  data.writeUInt8(tier, 16);
  data.writeBigUInt64LE(stakeId, 17);

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: staker, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: TBB_MINT, isSigner: false, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: stakerAta, isSigner: false, isWritable: true },
      { pubkey: stakeAccount, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  return new Transaction().add(ix);
}

export async function buildUnstakeTx(conn: Connection, staker: PublicKey, stakeAccount: PublicKey): Promise<Transaction> {
  const pool = getPoolPDA();
  const treasury = getTreasuryPDA();
  const vault = getVaultPDA(stakeAccount);
  const stakerAta = getAssociatedTokenAddressSync(TBB_MINT, staker, false, TOKEN_2022_PROGRAM_ID);
  const d = await disc('unstake');

  const tx = new Transaction();
  // A staker who zeroed & closed their TBB ATA while the stake was locked has no
  // destination for the payout — the program then fails Anchor 3012
  // AccountNotInitialized and every wallet (incl. Phantom) pre-simulation rejects.
  // Idempotent create-ATA: creates it if missing, no-op otherwise.
  const ataInfo = await conn.getAccountInfo(stakerAta);
  if (!ataInfo) {
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(
        staker, stakerAta, staker, TBB_MINT, TOKEN_2022_PROGRAM_ID,
      ),
    );
  }

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: staker, isSigner: true, isWritable: true },
      { pubkey: pool, isSigner: false, isWritable: true },
      { pubkey: TBB_MINT, isSigner: false, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: stakerAta, isSigner: false, isWritable: true },
      { pubkey: stakeAccount, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(d),
  });
  tx.add(ix);
  return tx;
}

export interface UserStake {
  address: PublicKey;
  amount: number;      // UI units
  tier: number;
  startTs: number;     // ms
  unlockTs: number;    // ms
  interest: number;    // UI units
  stakeIndex: bigint;
}

/** Fetch all StakeAccounts owned by `staker` via memcmp on the staker field (offset 8). */
export async function fetchUserStakes(conn: Connection, staker: PublicKey): Promise<UserStake[]> {
  const accounts = await conn.getProgramAccounts(PROGRAM_ID, {
    filters: [
      { dataSize: 8 + 32 + 32 + 8 + 1 + 2 + 8 + 8 + 8 + 8 + 1 },
      { memcmp: { offset: 8, bytes: staker.toBase58() } },
    ],
  });
  return accounts.map(({ pubkey, account }) => {
    const d = account.data;
    // disc(8) staker(32) pool(32) amount(8) tier(1) apr_bps(2) start_ts(8) unlock_ts(8) interest(8) stake_index(8) bump(1)
    let o = 8 + 32 + 32;
    const amount = Number(d.readBigUInt64LE(o)) / 1e6; o += 8;
    const tier = d.readUInt8(o); o += 1;
    o += 2; // apr_bps
    const startTs = Number(d.readBigInt64LE(o)) * 1000; o += 8;
    const unlockTs = Number(d.readBigInt64LE(o)) * 1000; o += 8;
    const interest = Number(d.readBigUInt64LE(o)) / 1e6; o += 8;
    const stakeIndex = d.readBigUInt64LE(o);
    return { address: pubkey, amount, tier, startTs, unlockTs, interest, stakeIndex };
  }).sort((a, b) => a.startTs - b.startTs);
}
