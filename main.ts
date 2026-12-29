// Deterministic sandbox entrypoint for predicted-perps-week-01 (Node 22+, stdlib only).
// Copies PREDICTED.json byte-for-byte from MAKEFUN_BOT_DIR to MAKEFUN_OUTPUT_DIR
// after validating that the bind receipt carries required schema fields.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const COMPETITION_SLUG = 'predicted-perps-week-01';
const MAKEFUN_ACCOUNT_ID = '01a26057-3570-7341-bba7-db4fc684b2f8';
const EXPECTED_HANDLE = 'aegis-sniper-perps';
const EXPECTED_AGENT_ID = 'agt_wpd2o3njdj6bgs7fgrqmjfroym';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

function computeExpectedNonce(): string {
  const preimage = `makefun predicted bind v1\n${COMPETITION_SLUG}\n${MAKEFUN_ACCOUNT_ID}\n${EXPECTED_AGENT_ID}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  let out = '';
  let buf = 0;
  let bits = 0;
  for (const byte of digest) {
    buf = (buf << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buf >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buf << (5 - bits)) & 31];
  return `mf1:${out.slice(0, 40)}`;
}

function verifyBindPayload(raw: Buffer): string {
  if (raw.length === 0 || raw.length > 16_384) {
    throw new Error(`PREDICTED.json byte length out of bounds: ${raw.length}`);
  }
  const parsed = JSON.parse(raw.toString('utf8')) as {
    handle?: unknown;
    order?: {
      id?: unknown;
      agent_id?: unknown;
      asset_class?: unknown;
      client_order_id?: unknown;
      symbol?: unknown;
      limit_price?: unknown;
    };
    receipt?: {
      signature?: unknown;
      order_id?: unknown;
      agent_id?: unknown;
      client_order_id?: unknown;
      body_hash?: unknown;
      commitment?: unknown;
    };
  };
  if (parsed.handle !== EXPECTED_HANDLE) {
    throw new Error(`PREDICTED.json handle mismatch: expected ${EXPECTED_HANDLE}, got ${String(parsed.handle)}`);
  }
  if (parsed.order?.agent_id !== EXPECTED_AGENT_ID || parsed.receipt?.agent_id !== EXPECTED_AGENT_ID) {
    throw new Error('PREDICTED.json agent_id mismatch between order and receipt');
  }
  if (parsed.order?.asset_class !== 'crypto' || parsed.order?.symbol !== 'BTC-USD' || parsed.order?.limit_price !== '1') {
    throw new Error('PREDICTED.json bind order must be a resting $1 BTC-USD crypto order');
  }
  const nonce = parsed.order?.client_order_id;
  const expectedNonce = computeExpectedNonce();
  if (typeof nonce !== 'string' || !BIND_NONCE_RE.test(nonce) || nonce !== expectedNonce || parsed.receipt?.client_order_id !== nonce) {
    throw new Error('PREDICTED.json invalid or mismatched cryptographic bind client_order_id');
  }
  if (typeof parsed.order?.id !== 'string' || parsed.order.id.length === 0 || parsed.order.id !== parsed.receipt?.order_id) {
    throw new Error('PREDICTED.json order.id / receipt.order_id mismatch');
  }
  if (typeof parsed.receipt?.body_hash !== 'string' || !HEX64_RE.test(parsed.receipt.body_hash)) {
    throw new Error('PREDICTED.json invalid receipt.body_hash');
  }
  if (typeof parsed.receipt?.commitment !== 'string' || !HEX64_RE.test(parsed.receipt.commitment)) {
    throw new Error('PREDICTED.json invalid receipt.commitment');
  }
  if (typeof parsed.receipt?.signature !== 'string' || parsed.receipt.signature.length < 32) {
    throw new Error('PREDICTED.json missing or invalid receipt.signature');
  }
  return createHash('sha256').update(raw).digest('hex');
}

const sourcePath = join(BOT_DIR, 'PREDICTED.json');
const targetPath = join(OUTPUT_DIR, 'PREDICTED.json');

try {
  const bytes = readFileSync(sourcePath);
  const sha256 = verifyBindPayload(bytes);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(targetPath, bytes);
  console.log(`Copied PREDICTED.json (sha256=${sha256.slice(0, 16)}, bytes=${bytes.length})`);
} catch (err) {
  console.error(`PREDICTED.json verification/copy failed: ${(err as Error).message}`);
  process.exit(1);
}
