// Find unlocked stakes whose staker ATA is MISSING, and simulate the FIXED
// unstake tx (idempotent create-ATA + unstake) for one of them.
import { Connection, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { createHash } from 'crypto';

const RPC = 'https://maud-njww5y-fast-mainnet.helius-rpc.com';
const PROGRAM_ID = new PublicKey('4KgvDmEjPJNtbiVhnZ9Cf1i1vgeZdKrCNKhHVTNTkLWT');
const TBB_MINT = new PublicKey('42cXQvAAr7hcPBPWAS4ocVtDyeJ4Fa6gRR2uG4gppump');
const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const conn = new Connection(RPC, 'confirmed');
const [pool] = PublicKey.findProgramAddressSync([Buffer.from('pool')], PROGRAM_ID);
const [treasury] = PublicKey.findProgramAddressSync([Buffer.from('treasury')], PROGRAM_ID);

function parseStake(d) {
  let o = 8;
  const staker = new PublicKey(d.subarray(o, o + 32)); o += 32 + 32;
  const amount = d.readBigUInt64LE(o); o += 8 + 1 + 2 + 8;
  const unlockTs = Number(d.readBigInt64LE(o)); o += 8 + 8;
  return { staker, amount, unlockTs };
}

const accounts = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: 116 }] });
const chainTime = await conn.getBlockTime(await conn.getSlot());
const unlocked = accounts.filter(({ account }) => parseStake(account.data).unlockTs <= chainTime);
console.log(`Unlocked stakes: ${unlocked.length}`);

// batch-check their ATAs
const ataKeys = unlocked.map(({ pubkey, account }) => {
  const s = parseStake(account.data);
  return { stakeAcct: pubkey, ...s, ata: getAssociatedTokenAddressSync(TBB_MINT, s.staker, false, TOKEN_2022_PROGRAM_ID) };
});
const infos = await conn.getMultipleAccountsInfo(ataKeys.map(x => x.ata));
const missing = ataKeys.filter((_, i) => !infos[i]);
console.log(`Unlocked stakes with MISSING staker ATA: ${missing.length}`);
for (const m of missing) console.log(`  stake ${m.stakeAcct.toBase58()} | ${Number(m.amount) / 1e6} TBB | staker ${m.staker.toBase58()}`);
if (missing.length === 0) { console.log('Nobody currently affected — fix is preventive for future zero-balance cases.'); process.exit(0); }

// Simulate the FIXED tx (create-ATA idempotent + unstake) for the first affected stake
const m = missing[0];
const vault = PublicKey.findProgramAddressSync([Buffer.from('vault'), m.stakeAcct.toBuffer()], PROGRAM_ID)[0];
const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
tx.add(createAssociatedTokenAccountIdempotentInstruction(m.staker, m.ata, m.staker, TBB_MINT, TOKEN_2022_PROGRAM_ID));
tx.add(new TransactionInstruction({
  programId: PROGRAM_ID,
  keys: [
    { pubkey: m.staker, isSigner: true, isWritable: true },
    { pubkey: pool, isSigner: false, isWritable: true },
    { pubkey: TBB_MINT, isSigner: false, isWritable: false },
    { pubkey: treasury, isSigner: false, isWritable: true },
    { pubkey: m.ata, isSigner: false, isWritable: true },
    { pubkey: m.stakeAcct, isSigner: false, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
  ],
  data: Buffer.from(disc('unstake')),
}));
tx.feePayer = m.staker;
tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
tx.signatures = [{ publicKey: m.staker, signature: Buffer.alloc(64) }];
const b58 = (await import('bs58')).default.encode(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: [b58, { sigVerify: false, replaceRecentBlockhash: true }] }) }).then(r => r.json());
const sim = res.result.value;
console.log(`\nFIXED-tx simulation for ${m.staker.toBase58()}:`);
console.log('err:', JSON.stringify(sim.err));
console.log('logs:\n' + (sim.logs || []).join('\n'));

// And the OLD tx (no create-ATA) for comparison — should FAIL, proving root cause
const oldTx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
oldTx.add(new TransactionInstruction({
  programId: PROGRAM_ID,
  keys: [
    { pubkey: m.staker, isSigner: true, isWritable: true },
    { pubkey: pool, isSigner: false, isWritable: true },
    { pubkey: TBB_MINT, isSigner: false, isWritable: false },
    { pubkey: treasury, isSigner: false, isWritable: true },
    { pubkey: m.ata, isSigner: false, isWritable: true },
    { pubkey: m.stakeAcct, isSigner: false, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
  ],
  data: Buffer.from(disc('unstake')),
}));
oldTx.feePayer = m.staker;
oldTx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
oldTx.signatures = [{ publicKey: m.staker, signature: Buffer.alloc(64) }];
const b58old = (await import('bs58')).default.encode(oldTx.serialize({ requireAllSignatures: false, verifySignatures: false }));
const resOld = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'simulateTransaction', params: [b58old, { sigVerify: false, replaceRecentBlockhash: true }] }) }).then(r => r.json());
console.log(`\nOLD-tx (unfixed) simulation: err=${JSON.stringify(resOld.result.value.err)}`);
