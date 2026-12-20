// Bitcoin side of a AtomicRune swap: a Taproot HTLC with two leaves.
//   claim leaf:  OP_SHA256 <hash> OP_EQUALVERIFY <maker_xonly> OP_CHECKSIG        (maker reveals the preimage)
//   refund leaf: <csv> OP_CHECKSEQUENCEVERIFY OP_DROP <taker_xonly> OP_CHECKSIG   (taker after csv blocks)
// Internal key is an unspendable NUMS point, so the key path cannot be used. Works in the browser and in Node
// (pass bitcoinjs-lib and tiny-secp256k1 in).
export function makeHtlc({ bitcoin, hashHex, makerXonlyHex, takerXonlyHex, csvBlocks, network }) {
  const h = Buffer.from(hashHex, 'hex'); const mk = Buffer.from(makerXonlyHex, 'hex'); const tk = Buffer.from(takerXonlyHex, 'hex');
  if (h.length !== 32 || mk.length !== 32 || tk.length !== 32) throw new Error('hash and keys must be 32 bytes');
  const claimLeaf = bitcoin.script.compile([bitcoin.opcodes.OP_SHA256, h, bitcoin.opcodes.OP_EQUALVERIFY, mk, bitcoin.opcodes.OP_CHECKSIG]);
  const refundLeaf = bitcoin.script.compile([bitcoin.script.number.encode(csvBlocks), bitcoin.opcodes.OP_CHECKSEQUENCEVERIFY, bitcoin.opcodes.OP_DROP, tk, bitcoin.opcodes.OP_CHECKSIG]);
  const NUMS = Buffer.from('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0', 'hex');
  const scriptTree = [{ output: claimLeaf }, { output: refundLeaf }];
  const p2tr = bitcoin.payments.p2tr({ internalPubkey: NUMS, scriptTree, network });
  return { address: p2tr.address, output: p2tr.output, claimLeaf, refundLeaf, scriptTree, internalPubkey: NUMS };
}

// Build and sign the maker's claim transaction: spend the HTLC utxo to `toAddress`, revealing `preimage`.
export function buildClaim({ bitcoin, htlc, utxo, preimageHex, makerSigner, toAddress, feeSats, network }) {
  const redeem = { output: htlc.claimLeaf, redeemVersion: 192 };
  const p = bitcoin.payments.p2tr({ internalPubkey: htlc.internalPubkey, scriptTree: htlc.scriptTree, redeem, network });
  const psbt = new bitcoin.Psbt({ network });
  psbt.addInput({ hash: utxo.txid, index: utxo.vout, witnessUtxo: { script: htlc.output, value: BigInt(utxo.value) },
    tapLeafScript: [{ leafVersion: 192, script: htlc.claimLeaf, controlBlock: p.witness[p.witness.length - 1] }] });
  psbt.addOutput({ address: toAddress, value: BigInt(utxo.value - feeSats) });
  psbt.signInput(0, makerSigner);
  psbt.finalizeInput(0, (idx, input) => {
    const sig = Buffer.from(input.tapScriptSig[0].signature);
    return { finalScriptWitness: witnessStack([sig, Buffer.from(preimageHex, 'hex'), htlc.claimLeaf, p.witness[p.witness.length - 1]]) };
  });
  return psbt.extractTransaction();
}

// Taker's refund after `csvBlocks` confirmations of the funding tx.
export function buildRefund({ bitcoin, htlc, utxo, takerSigner, toAddress, feeSats, csvBlocks, network }) {
  const redeem = { output: htlc.refundLeaf, redeemVersion: 192 };
  const p = bitcoin.payments.p2tr({ internalPubkey: htlc.internalPubkey, scriptTree: htlc.scriptTree, redeem, network });
  const psbt = new bitcoin.Psbt({ network });
  psbt.addInput({ hash: utxo.txid, index: utxo.vout, sequence: csvBlocks, witnessUtxo: { script: htlc.output, value: BigInt(utxo.value) },
    tapLeafScript: [{ leafVersion: 192, script: htlc.refundLeaf, controlBlock: p.witness[p.witness.length - 1] }] });
  psbt.addOutput({ address: toAddress, value: BigInt(utxo.value - feeSats) });
  psbt.signInput(0, takerSigner);
  psbt.finalizeInput(0, (idx, input) => ({ finalScriptWitness: witnessStack([input.tapScriptSig[0].signature, htlc.refundLeaf, p.witness[p.witness.length - 1]]) }));
  return psbt.extractTransaction();
}

// Read the preimage back out of a claim transaction's witness (so the taker can claim on Solana).
export function preimageFromClaimTx(txHexOrWitness) {
  // mempool.space exposes vin[i].witness as an array of hex strings: [sig, preimage, script, controlBlock]
  const w = Array.isArray(txHexOrWitness) ? txHexOrWitness : null;
  if (w && w.length >= 4 && w[1].length === 64) return w[1];
  return null;
}

export function witnessStack(items) {
  const parts = [varint(items.length)];
  for (const el of items) { const b = Buffer.from(el); parts.push(varint(b.length)); parts.push(b); }
  return Buffer.concat(parts);
}
function varint(n) { if (n < 0xfd) return Buffer.from([n]); const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
