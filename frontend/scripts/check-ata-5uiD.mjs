// Check GEaCqMFL's token accounts: does the Token-2022 ATA exist? Any classic SPL ATA?
import { Connection, PublicKey } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
const RPC = 'https://maud-njww5y-fast-mainnet.helius-rpc.com';
const conn = new Connection(RPC, 'confirmed');
const TBB_MINT = new PublicKey('42cXQvAAr7hcPBPWAS4ocVtDyeJ4Fa6gRR2uG4gppump');
const staker = new PublicKey('GEaCqMFLw3octWft2vksAGV4EfDdFntgerwybgxiqs7S');

const ata22 = getAssociatedTokenAddressSync(TBB_MINT, staker, false, TOKEN_2022_PROGRAM_ID);
const ataClassic = getAssociatedTokenAddressSync(TBB_MINT, staker, false, TOKEN_PROGRAM_ID);
for (const [name, pk] of [['Token-2022 ATA', ata22], ['classic SPL ATA', ataClassic]]) {
  const i = await conn.getAccountInfo(pk);
  console.log(`${name} ${pk.toBase58()}: ${i ? `EXISTS owner=${i.owner.toBase58()} bal=${Number(Buffer.from(i.data).readBigUInt64LE(64)) / 1e6}` : 'DOES NOT EXIST'}`);
}

// Any token accounts of any program for this mint?
const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner', params: [staker.toBase58(), { mint: TBB_MINT.toBase58() }, { programId: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58() }] }) }).then(r => r.json());
// wrong: programId filter expects token program. Do it properly:
for (const prog of [TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID]) {
  const r2 = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'getTokenAccountsByOwner', params: [staker.toBase58(), { mint: TBB_MINT.toBase58() }, { programId: prog.toBase58() }] }) }).then(r => r.json());
  const list = r2.result?.value || [];
  console.log(`\n${prog.toBase58() === TOKEN_2022_PROGRAM_ID.toBase58() ? 'Token-2022' : 'classic SPL'} accounts for TBB: ${list.length}`);
  for (const a of list) console.log('  ', a.pubkey.toBase58 ? a.pubkey : a.pubkey, 'bal:', Number(Buffer.from(a.account.data).readBigUInt64LE(64)) / 1e6);
}
