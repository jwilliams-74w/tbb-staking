// Full sim logs for the failing stake 5uiDpvwP (GEaCqMFL, 3M TBB)
import { Connection, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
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

// extra context
const vaultInfo = await conn.getAccountInfo(vault);
console.log('vault:', vaultInfo ? `lamports=${vaultInfo.lamports} bal=${Number(Buffer.from(vaultInfo.data).readBigUInt64LE(64)) / 1e6} TBB owner=${vaultInfo.owner.toBase58()}` : 'MISSING');
const stakeInfo = await conn.getAccountInfo(stakeAcct);
const d = stakeInfo.data;
console.log(`stake: tier=${d.readUInt8(8 + 64)} apr=${d.readUInt16LE(73)} unlock=${new Date(Number(d.readBigInt64LE(8 + 64 + 1 + 2 + 8)) * 1000).toISOString()} interest=${Number(d.readBigUInt64LE(8 + 64 + 1 + 2 + 8 + 8)) / 1e6}`);
const trInfo = await conn.getAccountInfo(treasury);
console.log('treasury bal:', Number(Buffer.from(trInfo.data).readBigUInt64LE(64)) / 1e6, 'TBB');
const poolInfo = await conn.getAccountInfo(pool);
let o = 8 + 32 + 32 + 32;
console.log('pool total_staked:', Number(poolInfo.data.readBigUInt64LE(o)) / 1e6, 'promised:', Number(poolInfo.data.readBigUInt64LE(o + 8)) / 1e6);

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
const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })).add(ix);
tx.feePayer = staker;
tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
tx.signatures = [{ publicKey: staker, signature: Buffer.alloc(64) }];
const b58 = (await import('bs58')).default.encode(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: [b58, { sigVerify: false, replaceRecentBlockhash: true }] }) }).then(r => r.json());
console.log('\nerr:', JSON.stringify(res.result.value.err));
console.log('logs:\n' + (res.result.value.logs || []).join('\n'));
