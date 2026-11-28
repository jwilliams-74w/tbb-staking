// Verify fix: simulate create-ATA(idempotent) + unstake for staker with NO ATA (GEaCqMFL, 3M TBB stake)
import { Connection, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { createHash } from 'crypto';

const RPC = 'https://maud-njww5y-fast-mainnet.helius-rpc.com';
const PROGRAM_ID = new PublicKey('4KgvDmEjPJNtbiVhnZ9Cf1i1vgeZdKrCNKhHVTNTkLWT');
const TBB_MINT = new PublicKey('42cXQvAAr7hcPBPWAS4ocVtDyeJ4Fa6gRR2uG4gppump');
const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const conn = new Connection(RPC, 'confirmed');
const [pool] = PublicKey.findProgramAddressSync([Buffer.from('pool')], PROGRAM_ID);
const [treasury] = PublicKey.findProgramAddressSync([Buffer.from('treasury')], PROGRAM_ID);

const stakeAcct = new PublicKey('5uiDpvwP5DyBA3tY7d1EYNz6vUxjRQJtTFWqiwJTcuv2');
const staker = new PublicKey('GEaCqMFLw3octWft2vksAGV4EfDdFntgerwybgxiqs7S');
const vault = PublicKey.findProgramAddressSync([Buffer.from('vault'), stakeAcct.toBuffer()], PROGRAM_ID)[0];
const stakerAta = getAssociatedTokenAddressSync(TBB_MINT, staker, false, TOKEN_2022_PROGRAM_ID);

// replicate the new buildUnstakeTx: ATA missing → add idempotent create
const ataInfo = await conn.getAccountInfo(stakerAta);
console.log('staker ATA missing?', !ataInfo);
const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
if (!ataInfo) tx.add(createAssociatedTokenAccountIdempotentInstruction(staker, stakerAta, staker, TBB_MINT, TOKEN_2022_PROGRAM_ID));

const ix = new TransactionInstruction({
  programId: PROGRAM_ID,
  keys: [
    { pubkey: staker, isSigner: true, isWritable: true },
    { pubkey: pool, isSigner: false, isWritable: true },
    { pubkey: TBB_MINT, isSigner: false, isWritable: false },
    { pubkey: treasury, isSigner: false, isWritable: true },
    { pubkey: stakerAta, isSigner: false, isWritable: true },
    { pubkey: stakeAcct, isSigner: false, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
  ],
  data: Buffer.from(disc('unstake')),
});
tx.add(ix);
tx.feePayer = staker;
tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
tx.signatures = [{ publicKey: staker, signature: Buffer.alloc(64) }];
const b58 = (await import('bs58')).default.encode(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: [b58, { sigVerify: false, replaceRecentBlockhash: true }] }) }).then(r => r.json());
const sim = res.result.value;
console.log('err:', JSON.stringify(sim.err));
console.log('logs:\n' + (sim.logs || []).join('\n'));
