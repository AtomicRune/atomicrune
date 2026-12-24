// Bitcoin and Zcash sides of the /verify page: rebuilds the Taproot HTLC address from the four values stored in the escrow
// (hash, maker key, taker key, csv blocks). Bundled with esbuild to ../verify/htlc.js. Pure computation, no network.
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { makeHtlc, preimageFromClaimTx } from '../client/btc-htlc.js';
import { makeZecHtlc, preimageFromZecRaw, locktimeFor, chainOfNonce } from '../client/zec-htlc.js';
bitcoin.initEccLib(ecc);
window.ATOMICRUNE_HTLC = {
  address: (hashHex, makerXonlyHex, takerXonlyHex, csvBlocks) =>
    makeHtlc({ bitcoin, hashHex, makerXonlyHex, takerXonlyHex, csvBlocks, network: bitcoin.networks.bitcoin }).address,
  preimageFromWitness: preimageFromClaimTx,
  // Zcash side: P2SH HTLC on the transparent pool, locktime = acceptedAt + blocks × 600 s
  zecAddress: (hashHex, makerXonlyHex, takerXonlyHex, locktime) => makeZecHtlc({ hashHex, makerXonlyHex, takerXonlyHex, locktime }).address,
  zecPreimageFromRaw: preimageFromZecRaw, zecLocktime: locktimeFor, chainOfNonce,
};
