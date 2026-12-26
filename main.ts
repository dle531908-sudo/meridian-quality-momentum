// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, standard library only).
// The grading container has no network, so the only job here is to hand over the bind receipt.

import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const sourceRoot = process.env.MAKEFUN_BOT_DIR || '/bot';
const destinationRoot = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const receipt = join(sourceRoot, 'PREDICTED.json');
const placed = join(destinationRoot, 'PREDICTED.json');

try {
  mkdirSync(dirname(placed), { recursive: true });
  copyFileSync(receipt, placed);
} catch (error) {
  process.stderr.write(`could not place PREDICTED.json at ${placed}: ${(error as Error).message}\n`);
  process.exit(1);
}
