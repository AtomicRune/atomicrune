// The third-party libraries the protocol uses, re-exported from one place so tools outside swap/ (the MCP server)
// resolve them from swap/node_modules and need no install of their own.
export { Connection, PublicKey } from '@solana/web3.js';
export * as bitcoin from 'bitcoinjs-lib';
export * as ecc from 'tiny-secp256k1';
