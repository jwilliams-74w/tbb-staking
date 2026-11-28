// One-off: verify the bot wallet's TBB ATA exists (must exist to receive the 1.95M transfer)
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { config, loadWalletKeypair } from "../src/config.mjs";

const TBB_MINT = new PublicKey("42cXQvAAr7hcPBPWAS4ocVtDyeJ4Fa6gRR2uG4gppump");
const conn = new Connection(config.rpcUrl);
const wallet = loadWalletKeypair();
const ata = getAssociatedTokenAddressSync(TBB_MINT, wallet.publicKey, false, TOKEN_2022_PROGRAM_ID);
const info = await conn.getAccountInfo(ata);
console.log("bot wallet :", wallet.publicKey.toBase58());
console.log("TBB ATA    :", ata.toBase58());
console.log("ATA exists :", !!info);
if (info) {
  const bal = await conn.getTokenAccountBalance(ata);
  console.log("TBB balance:", Number(bal.value.amount) / 1e6);
} else {
  console.log("=> ATA does NOT exist — a TBB transfer would bounce.");
  console.log("   To create it, run: node scripts/create-bot-ata.mjs --execute");
  console.log("   (it would add an idempotent create-ATA instruction funded by the bot wallet)");
  process.exitCode = 1;
}
