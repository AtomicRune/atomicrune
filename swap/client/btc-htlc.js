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

// ---------- P2WSH variant: no key path at all ----------
// Same two spends, one witness script behind a sha256 instead of a Taproot tree behind a tweaked key:
//   OP_IF   OP_SHA256 <hash> OP_EQUALVERIFY <maker_pub> OP_CHECKSIG                       (maker reveals the preimage)
//   OP_ELSE <csv> OP_CHECKSEQUENCEVERIFY OP_DROP <taker_pub> OP_CHECKSIG OP_ENDIF         (taker after csv blocks)
// What the chain shows until the spend is sha256(script) and nothing else: no public key, no tweaked output key, no
// NUMS point whose discrete log a quantum computer could take. The keys are the escrow's x-only keys lifted to even y
// (02 ‖ x); a signer whose key has odd y signs with the negated private key (see evenPrivateKey).
export function makeHtlcWsh({ bitcoin, hashHex, makerXonlyHex, takerXonlyHex, csvBlocks, network }) {
  const h = Buffer.from(hashHex, 'hex'); const mk = liftX(makerXonlyHex); const tk = liftX(takerXonlyHex);
  if (h.length !== 32) throw new Error('hash must be 32 bytes');
  const OP = bitcoin.opcodes;
  const witnessScript = Buffer.from(bitcoin.script.compile([
    OP.OP_IF, OP.OP_SHA256, h, OP.OP_EQUALVERIFY, mk, OP.OP_CHECKSIG,
    OP.OP_ELSE, bitcoin.script.number.encode(csvBlocks), OP.OP_CHECKSEQUENCEVERIFY, OP.OP_DROP, tk, OP.OP_CHECKSIG, OP.OP_ENDIF]));
  const p2wsh = bitcoin.payments.p2wsh({ redeem: { output: witnessScript, network }, network });
  return { kind: 'wsh', address: p2wsh.address, output: Buffer.from(p2wsh.output), witnessScript, makerPub: mk, takerPub: tk };
}
export function liftX(xonlyHex) {
  const x = Buffer.from(xonlyHex, 'hex'); if (x.length !== 32) throw new Error('key must be 32 bytes');
  return Buffer.concat([Buffer.from([2]), x]);
}
// The private key that signs for 02 ‖ x: the key itself when its public key has even y, n − d when it has odd y.
export function evenPrivateKey(privateKey, ecc) {
  const pub = ecc.pointFromScalar(privateKey, true);
  return pub[0] === 2 ? Buffer.from(privateKey) : Buffer.from(ecc.privateNegate(privateKey));
}
// Maker's claim from the P2WSH HTLC: witness [sig, preimage, 01, script].
export function buildClaimWsh({ bitcoin, htlc, utxo, preimageHex, makerSigner, toAddress, feeSats, network }) {
  const psbt = new bitcoin.Psbt({ network });
  psbt.addInput({ hash: utxo.txid, index: utxo.vout, witnessUtxo: { script: htlc.output, value: BigInt(utxo.value) }, witnessScript: htlc.witnessScript });
  psbt.addOutput({ address: toAddress, value: BigInt(utxo.value - feeSats) });
  psbt.signInput(0, makerSigner);
  psbt.finalizeInput(0, (idx, input) => ({ finalScriptWitness: witnessStack([Buffer.from(input.partialSig[0].signature), Buffer.from(preimageHex, 'hex'), Buffer.from([1]), htlc.witnessScript]) }));
  return psbt.extractTransaction();
}
// Taker's refund after csvBlocks confirmations: witness [sig, <empty>, script].
export function buildRefundWsh({ bitcoin, htlc, utxo, takerSigner, toAddress, feeSats, csvBlocks, network }) {
  const psbt = new bitcoin.Psbt({ network });
  psbt.addInput({ hash: utxo.txid, index: utxo.vout, sequence: csvBlocks, witnessUtxo: { script: htlc.output, value: BigInt(utxo.value) }, witnessScript: htlc.witnessScript });
  psbt.addOutput({ address: toAddress, value: BigInt(utxo.value - feeSats) });
  psbt.signInput(0, takerSigner);
  psbt.finalizeInput(0, (idx, input) => ({ finalScriptWitness: witnessStack([Buffer.from(input.partialSig[0].signature), Buffer.alloc(0), htlc.witnessScript]) }));
  return psbt.extractTransaction();
}

// Litecoin: the same P2WSH script, byte for byte, on a chain with the same opcodes (CSV since 2016, SegWit since 2017).
// Only the address prefix changes. Escrow nonce top byte 3.
export const LITECOIN = { messagePrefix: '\x19Litecoin Signed Message:\n', bech32: 'ltc', bip32: { public: 0x019da462, private: 0x019d9cfe }, pubKeyHash: 0x30, scriptHash: 0x32, wif: 0xb0 };
