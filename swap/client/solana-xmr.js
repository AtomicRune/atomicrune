// Solana side of the Monero leg: manual Anchor-compatible encoding for program atomicrune_xmr
// (same conventions as solana-swap.js; seeds "xmr" instead of "escrow", points instead of a hash).
import { PublicKey, TransactionInstruction, SystemProgram, SYSVAR_RENT_PUBKEY } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { createHash } from 'node:crypto';

export const XMR_PROGRAM_ID = new PublicKey((typeof process !== 'undefined' && process.env?.ATOMICRUNE_XMR_PROGRAM) || '3qAdMKWuvbj7X4BbaP56Y5Px572yF71jgf8B9SAzkS4V');
const disc = name => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
export const ESCROW_SIZE = 8 + 32 * 4 + 8 + 32 * 4 + 8 * 5 + 3;

export function escrowPda(maker, mint, nonce) {
  return PublicKey.findProgramAddressSync([Buffer.from('xmr'), maker.toBuffer(), mint.toBuffer(), u64(nonce)], XMR_PROGRAM_ID)[0];
}
export function vaultPda(escrow) { return PublicKey.findProgramAddressSync([Buffer.from('vault'), escrow.toBuffer()], XMR_PROGRAM_ID)[0]; }

export function lockIx({ maker, mint, amount, makerPoint, expiry, wantPiconero, xmrNet = 0, nonce }) {
  const escrow = escrowPda(maker, mint, nonce); const vault = vaultPda(escrow);
  const data = Buffer.concat([disc('lock'), u64(amount), Buffer.from(makerPoint, 'hex'), i64(expiry), u64(wantPiconero), Buffer.from([xmrNet]), u64(nonce)]);
  const keys = [
    { pubkey: maker, isSigner: true, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: getAssociatedTokenAddressSync(mint, maker), isSigner: false, isWritable: true },
    { pubkey: escrow, isSigner: false, isWritable: true }, { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
  ];
  return { ix: new TransactionInstruction({ programId: XMR_PROGRAM_ID, keys, data }), escrow, vault };
}
export function acceptIx({ taker, escrow, takerPoint }) {
  const data = Buffer.concat([disc('accept'), Buffer.from(takerPoint, 'hex')]);
  return new TransactionInstruction({ programId: XMR_PROGRAM_ID, keys: [{ pubkey: taker, isSigner: true, isWritable: false }, { pubkey: escrow, isSigner: false, isWritable: true }], data });
}
export function claimIx({ taker, maker, escrow, mint, takerScalar }) {
  const data = Buffer.concat([disc('claim'), Buffer.from(takerScalar, 'hex')]);
  const keys = [
    { pubkey: taker, isSigner: true, isWritable: true }, { pubkey: maker, isSigner: false, isWritable: true },
    { pubkey: escrow, isSigner: false, isWritable: true }, { pubkey: vaultPda(escrow), isSigner: false, isWritable: true },
    { pubkey: getAssociatedTokenAddressSync(mint, taker), isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId: XMR_PROGRAM_ID, keys, data });
}
export function refundIx({ maker, escrow, mint, makerScalar }) {
  const data = Buffer.concat([disc('refund'), Buffer.from(makerScalar, 'hex')]);
  const keys = [
    { pubkey: maker, isSigner: true, isWritable: true }, { pubkey: escrow, isSigner: false, isWritable: true },
    { pubkey: vaultPda(escrow), isSigner: false, isWritable: true },
    { pubkey: getAssociatedTokenAddressSync(mint, maker), isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId: XMR_PROGRAM_ID, keys, data });
}
export function decodeEscrow(data) {
  let o = 8; const pk = () => { const k = new PublicKey(data.subarray(o, o + 32)); o += 32; return k; };
  const U64 = () => { const v = data.readBigUInt64LE(o); o += 8; return v; }; const I64 = () => { const v = data.readBigInt64LE(o); o += 8; return v; };
  const B32 = () => { const v = data.subarray(o, o + 32).toString('hex'); o += 32; return v; };
  const e = { maker: pk(), mint: pk(), vault: pk(), taker: pk(), amount: U64(), makerPoint: B32(), takerPoint: B32(), makerScalar: B32(), takerScalar: B32(), expiry: I64(), createdAt: I64(), acceptedAt: I64(), wantPiconero: U64(), nonce: U64() };
  e.xmrNet = data[o]; o += 1; e.status = data[o]; o += 1; e.bump = data[o]; o += 1;
  e.statusText = ['open', 'claimed', 'refunded', 'accepted'][e.status] || 'unknown';
  e.net = ['mainnet', 'stagenet', 'testnet'][e.xmrNet];
  return e;
}
export async function listEscrows(connection, { mint } = {}) {
  const filters = [{ dataSize: ESCROW_SIZE }];
  if (mint) filters.push({ memcmp: { offset: 8 + 32, bytes: mint.toBase58() } });
  const accs = await connection.getProgramAccounts(XMR_PROGRAM_ID, { filters });
  return accs.map(a => ({ address: a.pubkey, ...decodeEscrow(a.account.data) }));
}
