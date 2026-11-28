// Compare each live stake's amount vs its vault token balance.
import { Connection, PublicKey } from '@solana/web3.js';
const RPC = 'https://maud-njww5y-fast-mainnet.helius-rpc.com';
const PROGRAM_ID = new PublicKey('4KgvDmEjPJNtbiVhnZ9Cf1i1vgeZdKrCNKhHVTNTkLWT');
const conn = new Connection(RPC, 'confirmed');
function parseStake(d) {
  let o = 8;
  const staker = new PublicKey(d.subarray(o, o + 32)); o += 32 + 32;
  const amount = d.readBigUInt64LE(o); o += 8 + 1 + 2 + 8 + 8;
  const interest = d.readBigUInt64LE(o);
  return { staker, amount, interest };
}
const accounts = await conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: 116 }] });
// batched multipleAccounts
const vaultKeys = accounts.map(({ pubkey }) => PublicKey.findProgramAddressSync([Buffer.from('vault'), pubkey.toBuffer()], PROGRAM_ID)[0]);
const infos = await conn.getMultipleAccountsInfo(vaultKeys);
let mism = 0;
for (let i = 0; i < accounts.length; i++) {
  const s = parseStake(accounts[i].account.data);
  const v = infos[i];
  const vBal = v ? Number(v.data.readBigUInt64LE(64)) : -1;
  const ok = vBal === Number(s.amount);
  if (!ok) { mism++; console.log(`MISMATCH stake ${accounts[i].pubkey.toBase58()}: stake amt ${Number(s.amount) / 1e6} TBB, vault bal ${vBal / 1e6} TBB (staker ${s.staker.toBase58()})`); }
}
console.log(`${mism} mismatches out of ${accounts.length}`);
