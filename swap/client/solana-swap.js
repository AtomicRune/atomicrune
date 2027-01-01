// Solana side of a AtomicRune swap, without the Anchor client: manual Anchor-compatible encoding
// (8-byte discriminators = sha256("global:<name>")[0..8], Borsh args, account order as in lib.rs).
import { PublicKey, TransactionInstruction, SystemProgram, SYSVAR_RENT_PUBKEY } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { createHash } from 'node:crypto';

export const PROGRAM_ID = new PublicKey((typeof process !== 'undefined' && process.env?.ATOMICRUNE_SWAP_PROGRAM) || '5J3jasFCxC2VYransEAhNabPKiT7o9qZbQU4goGben5U');
const disc = name => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };

export function escrowPda(maker, mint, nonce) {
  return PublicKey.findProgramAddressSync([Buffer.from('escrow'), maker.toBuffer(), mint.toBuffer(), u64(nonce)], PROGRAM_ID)[0];
}
export function vaultPda(escrow) { return PublicKey.findProgramAddressSync([Buffer.from('vault'), escrow.toBuffer()], PROGRAM_ID)[0]; }

export function lockIx({ maker, mint, amount, hash, expiry, wantSats, btcXonly, btcCsvBlocks, nonce }) {
  const escrow = escrowPda(maker, mint, nonce); const vault = vaultPda(escrow);
  const data = Buffer.concat([disc('lock'), u64(amount), Buffer.from(hash, 'hex'), i64(expiry), u64(wantSats), Buffer.from(btcXonly, 'hex'), u16(btcCsvBlocks), u64(nonce)]);
  const keys = [
    { pubkey: maker, isSigner: true, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: getAssociatedTokenAddressSync(mint, maker), isSigner: false, isWritable: true },
    { pubkey: escrow, isSigner: false, isWritable: true }, { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
  ];
  return { ix: new TransactionInstruction({ programId: PROGRAM_ID, keys, data }), escrow, vault };
}
export function acceptIx({ taker, escrow, takerBtcXonly }) {
  const data = Buffer.concat([disc('accept'), Buffer.from(takerBtcXonly, 'hex')]);
  return new TransactionInstruction({ programId: PROGRAM_ID, keys: [{ pubkey: taker, isSigner: true, isWritable: false }, { pubkey: escrow, isSigner: false, isWritable: true }], data });
}
export function claimIx({ taker, maker, escrow, mint, preimage }) {
  const data = Buffer.concat([disc('claim'), Buffer.from(preimage, 'hex')]);
  const keys = [
    { pubkey: taker, isSigner: true, isWritable: true }, { pubkey: maker, isSigner: false, isWritable: true },
    { pubkey: escrow, isSigner: false, isWritable: true }, { pubkey: vaultPda(escrow), isSigner: false, isWritable: true },
    { pubkey: getAssociatedTokenAddressSync(mint, taker), isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId: PROGRAM_ID, keys, data });
}
export function refundIx({ maker, escrow, mint }) {
  const keys = [
    { pubkey: maker, isSigner: true, isWritable: true }, { pubkey: escrow, isSigner: false, isWritable: true },
    { pubkey: vaultPda(escrow), isSigner: false, isWritable: true },
    { pubkey: getAssociatedTokenAddressSync(mint, maker), isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId: PROGRAM_ID, keys, data: disc('refund') });
}

// Decode an Escrow account (layout from lib.rs, after the 8-byte account discriminator).
export function decodeEscrow(data) {
  let o = 8; const pk = () => { const k = new PublicKey(data.subarray(o, o + 32)); o += 32; return k; };
  const U64 = () => { const v = data.readBigUInt64LE(o); o += 8; return v; }; const I64 = () => { const v = data.readBigInt64LE(o); o += 8; return v; };
  const B32 = () => { const v = data.subarray(o, o + 32).toString('hex'); o += 32; return v; };
  const e = { maker: pk(), mint: pk(), vault: pk(), taker: pk(), amount: U64(), hash: B32(), preimage: B32(), expiry: I64(), createdAt: I64(), wantSats: U64(), btcXonly: B32() };
  e.btcCsvBlocks = data.readUInt16LE(o); o += 2; e.nonce = U64(); e.status = data[o]; o += 1; e.bump = data[o]; o += 1;
  e.takerBtcXonly = B32(); e.acceptedAt = I64();
  e.statusText = ['open', 'claimed', 'refunded', 'accepted'][e.status] || 'unknown';
  return e;
}
export const HASH_OFFSET = 8 + 32 * 4 + 8; // where the 32-byte hash sits in the account (after discriminator, 4 keys, amount)
export async function listEscrows(connection, { mint, hash } = {}) {
  const filters = [{ dataSize: 8 + 32 * 4 + 8 + 32 + 32 + 8 + 8 + 8 + 32 + 2 + 8 + 1 + 1 + 32 + 8 }];
  if (mint) filters.push({ memcmp: { offset: 8 + 32, bytes: mint.toBase58() } });
  if (hash) filters.push({ memcmp: { offset: HASH_OFFSET, bytes: new PublicKey(Buffer.from(hash, 'hex')).toBase58() } }); // 32 bytes, base58 like a key
  const accs = await connection.getProgramAccounts(PROGRAM_ID, { filters });
  return accs.map(a => ({ address: a.pubkey, ...decodeEscrow(a.account.data) }));
}
export const sha256hex = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
