// Deterministic sandbox entrypoint for predicted-perps-week-01 (Node 22+, stdlib only).
// Copies PREDICTED.json byte-for-byte from MAKEFUN_BOT_DIR to MAKEFUN_OUTPUT_DIR
// after validating that the bind receipt carries required schema fields.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function verifyBindPayload(raw: Buffer): string {
  if (raw.length === 0 || raw.length > 16_384) {
    throw new Error(`PREDICTED.json byte length out of bounds: ${raw.length}`);
  }
  const parsed = JSON.parse(raw.toString('utf8')) as {
    handle?: unknown;
    order?: { client_order_id?: unknown; symbol?: unknown };
    receipt?: { signature?: unknown; order_id?: unknown };
  };
  if (typeof parsed.handle !== 'string' || parsed.handle.length === 0) {
    throw new Error('PREDICTED.json missing handle');
  }
  const nonce = parsed.order?.client_order_id;
  if (typeof nonce !== 'string' || !BIND_NONCE_RE.test(nonce)) {
    throw new Error('PREDICTED.json invalid bind client_order_id');
  }
  if (typeof parsed.receipt?.signature !== 'string' || parsed.receipt.signature.length === 0) {
    throw new Error('PREDICTED.json missing receipt.signature');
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
