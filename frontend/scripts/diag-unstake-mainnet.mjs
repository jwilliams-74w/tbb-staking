// Diagnose mainnet unstake: list all live stakes, find unlocked ones, and simulate an unstake tx.
import { Connection, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram, Keypair } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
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
  const staker = new PublicKey(d.subarray(o, o + 32)); o += 32; o += 32;
  const amount = d.readBigUInt64LE(o); o += 8;
  const tier = d.readUInt8(o); o += 1;
  const aprBps = d.readUInt16LE(o); o += 2;
  const startTs = Number(d.readBigInt64LE(o)); o += 8;
  const unlockTs = Number(d.readBigInt64LE(o)); o += 8;
  const interest = d.readBigUInt64LE(o); o += 8;
  const stakeIndex = d.readBigUInt64LE(o);
  return { staker, amount, tier, aprBps, startTs, unlockTs, interest, stakeIndex };
}

const accounts = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: 8 + 32 + 32 + 8 + 1 + 2 + 8 + 8 + 8 + 8 + 1 }] });
const slot = await conn.getSlot();
const chainTime = await conn.getBlockTime(slot);
const now = new Date(chainTime * 1000);
console.log(`${accounts.length} live stake accounts | chain time ${now.toISOString()}`);
for (const { pubkey, account } of accounts) {
  const s = parseStake(account.data);
  const unlocked = chainTime >= s.unlockTs;
  console.log(`stake #${s.stakeIndex} staker ${s.staker.toBase58()} tier ${s.tier} ${Number(s.amount) / 1e6} TBB, unlock ${new Date(s.unlockTs * 1000).toISOString()} ${unlocked ? '→ UNLOCKED' : '(locked)'}${unlocked ? '  acct ' + pubkey.toBase58() : ''}`);
}

// Take the first unlocked stake and simulate an unstake tx for its owner.
const unlocked = accounts.filter(({ account }) => chainTime >= parseStake(account.data).unlockTs);
if (unlocked.length === 0) { console.log('\nNo unlocked stakes found.'); process.exit(0); }
const { pubkey: stakeAcct, account } = unlocked[0];
const s = parseStake(account.data);
console.log(`\nSimulating unstake for stake #${s.stakeIndex} (staker ${s.staker.toBase58()})`);
const vault = PublicKey.findProgramAddressSync([Buffer.from('vault'), stakeAcct.toBuffer()], PROGRAM_ID)[0];
const stakerAta = getAssociatedTokenAddressSync(TBB_MINT, s.staker, false, TOKEN_2022_PROGRAM_ID);

// Does the staker even have an ATA?
const ataInfo = await conn.getAccountInfo(stakerAta);
console.log(`staker ATA ${stakerAta.toBase58()}: ${ataInfo ? 'exists' : 'MISSING'}`);
const vaultInfo = await conn.getAccountInfo(vault);
console.log(`vault ${vault.toBase58()}: ${vaultInfo ? vaultInfo.lamports + ' lamports, token bal ' + Buffer(vaultInfo.data).readUInt32LE(64) : 'MISSING'}`);
const trInfo = await conn.getAccountInfo(treasury);
console.log(`treasury ${treasury.toBase58()}: ${trInfo ? 'token bal ' + Buffer(trInfo.data).readBigUInt64LE(64) : 'MISSING'}`);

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
for (const [name, pk] of [['pool', pool], ['treasury', treasury], ['staker', s.staker], ['stakerAta', stakerAta], ['stakeAcct', stakeAcct], ['vault', vault], ['mint', TBB_MINT], ['tokenprog', TOKEN_2022_PROGRAM_ID]]) {
  const i = await conn.getAccountInfo(pk);
  console.log(`${name}: ${i ? 'EXISTS owner=' + i.owner.toBase58() + ' len=' + i.data.length : '*** MISSING ***'}`);
}
try {
  const wire = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const b58 = (await import('bs58')).default.encode(wire);
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: [b58, { sigVerify: false, replaceRecentBlockhash: true }] }) }).then(r => r.json());
  if (res.error) { console.error('sim rpc error', res.error); process.exit(1); }
  const sim = res.result.value;
  console.log('Full sim result:', JSON.stringify(res.result.value, null, 2));
} catch (e) { console.error('sim error', e); }
