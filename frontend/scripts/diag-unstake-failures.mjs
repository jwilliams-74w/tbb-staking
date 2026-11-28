// Scan recent program transactions for FAILED unstake attempts + simulate every unlocked stake.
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

// ---- 1) Recent program txs: find failures ----
const sigs = await conn.getSignaturesForAddress(PROGRAM_ID, null, 'confirmed');
console.log(`last ${sigs.length} program txs`);
const failed = sigs.filter(s => s.err);
console.log(`FAILED txs: ${failed.length}`);
for (const f of failed.slice(0, 15)) {
  console.log(`  ${f.signature} @${new Date((f.blockTime || 0) * 1000).toISOString()} err=${JSON.stringify(f.err).slice(0, 140)} memo="${(f.memo || '').slice(0, 60)}"`);
}

// ---- 2) Parse failed txs to see if they're unstake attempts ----
for (const f of failed.slice(0, 8)) {
  try {
    const t = await conn.getTransaction(f.signature, { maxSupportedTransactionVersion: 0 });
    if (!t) { console.log(`  (tx ${f.signature.slice(0, 12)} not fetchable)`); continue; }
    const ix = t.transaction.message.instructions;
    const meta = t.meta;
    const logTail = (meta?.logMessages || []).slice(-4).join(' | ').slice(0, 220);
    console.log(`  TX ${f.signature.slice(0, 16)}: ${ix.length} ix, feePayer=${t.transaction.message.accountKeys[0].toBase58().slice(0, 8)}…`);
    console.log(`    logs tail: ${logTail}`);
  } catch (e) { console.log(`  parse err ${e.message}`); }
}

// ---- 3) Simulate EVERY unlocked stake like the site does ----
function parseStake(d) {
  let o = 8;
  const staker = new PublicKey(d.subarray(o, o + 32)); o += 32; o += 32;
  const amount = d.readBigUInt64LE(o); o += 8;
  const tier = d.readUInt8(o); o += 1; o += 2; o += 8;
  const unlockTs = Number(d.readBigInt64LE(o)); o += 8;
  const interest = d.readBigUInt64LE(o);
  return { staker, amount, tier, unlockTs, interest };
}
const accounts = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: 116 }] });
const chainTime = await conn.getBlockTime(await conn.getSlot());
const unlocked = accounts.filter(({ account }) => chainTime >= parseStake(account.data).unlockTs);
console.log(`\nSimulating ${unlocked.length} unlocked stakes as the site builds them:`);
for (const { pubkey: stakeAcct, account } of unlocked) {
  const s = parseStake(account.data);
  const vault = PublicKey.findProgramAddressSync([Buffer.from('vault'), stakeAcct.toBuffer()], PROGRAM_ID)[0];
  const stakerAta = getAssociatedTokenAddressSync(TBB_MINT, s.staker, false, TOKEN_2022_PROGRAM_ID);
  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: s.staker, isSigner: true, isWritable: true },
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
  tx.feePayer = s.staker;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.signatures = [{ publicKey: s.staker, signature: Buffer.alloc(64) }];
  const b58 = (await import('bs58')).default.encode(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: [b58, { sigVerify: false, replaceRecentBlockhash: true }] }) }).then(r => r.json());
  const sim = res.result.value;
  const lastLog = (sim.logs || []).filter(l => l.includes('Error') || l.includes('failed')).slice(-1)[0] || 'ok';
  console.log(`  ${sim.err ? '❌ ' + JSON.stringify(sim.err) : '✅ OK'} stake ${stakeAcct.toBase58().slice(0, 8)}… staker ${s.staker.toBase58().slice(0, 8)}… ${Number(s.amount) / 1e6} TBB ${sim.err ? '| ' + lastLog : ''}`);
}
