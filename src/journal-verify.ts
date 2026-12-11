/**
 * Copyright 2026 Circle Internet Group, Inc.  All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

// bun run journal:verify <path> [--head <hash>] checks every line of a hash-chained journal.
// Exit 0: the chain is whole, and --head, when given, is the entryHash of one of its entries or GENESIS.
// Exit 1: the chain is broken or --head matches no entry. Exit 2: the file cannot be read, or the arguments are wrong.
// The chain has no key, so a cut from the end or a full rewrite still gives a whole chain. A head hash that is kept
// outside this machine, such as the one in each Telegram approval message, shows those changes up to that entry.
// The harness appends entries after it sends the approval message, so the anchor need not be the last entry.
// An approval before the first entry carries GENESIS, the hash before entry 1. That anchor shows nothing.

import { readFileSync } from 'node:fs';
import { GENESIS_HASH, verifyJournalText } from './journal';

const usage = 'Usage: bun run journal:verify <path/to/journal.jsonl> [--head <expectedHeadHash>]';
const args = process.argv.slice(2);
let path: string | undefined;
let expectedHead: string | undefined;
for (let index = 0; index < args.length; index++) {
  const arg = args[index]!;
  if (arg === '--head') {
    const value = args[++index];
    if (!value || value.startsWith('--') || expectedHead !== undefined) { console.error(usage); process.exit(2); }
    expectedHead = value.trim().toLowerCase();
  } else if (arg.startsWith('--') || path !== undefined) {
    console.error(usage); process.exit(2);
  } else {
    path = arg;
  }
}
if (!path) { console.error(usage); process.exit(2); }

// Read once: the chain check and the --head lookup use the same copy. A read failure is not a broken chain.
let text: string;
try { text = readFileSync(path, 'utf8'); } catch (error) {
  const code = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
  console.error(`Cannot read journal ${path}: ${code}`);
  process.exit(2);
}

const result = verifyJournalText(text);
if (!result.ok) {
  console.error(`BROKEN at line ${result.brokenLine}: ${result.reason}`);
  process.exit(1);
}
if (expectedHead === GENESIS_HASH.toLowerCase()) {
  if (result.count === 0) console.log(`OK: 0 entries verified (head ${GENESIS_HASH})`);
  else console.log(`OK: ${result.count} entries verified (anchor ${GENESIS_HASH} before entry 1; ${result.count} entries follow)`);
  console.log(`Note: ${GENESIS_HASH} is the hash before entry 1. It does not show a cut from the end or a full rewrite.`);
} else if (expectedHead !== undefined) {
  // The chain is whole here, so every non-blank line is a JSON entry with an entryHash.
  const hashes = text.split('\n').filter(line => line.trim())
    .map(line => (JSON.parse(line) as { entryHash?: unknown }).entryHash);
  const anchor = hashes.indexOf(expectedHead);
  if (anchor < 0) {
    console.error(`BROKEN: head hash mismatch: no entry in this journal has entryHash ${expectedHead} (the journal head is ${result.headHash} after ${result.count} entries)`);
    process.exit(1);
  }
  console.log(`OK: ${result.count} entries verified (head ${result.headHash}), and --head matches entry ${anchor + 1}`);
  const after = result.count - anchor - 1;
  if (after) console.log(`Note: ${after} entries follow the --head entry. --head does not show a cut from the end after that entry.`);
} else {
  console.log(`OK: ${result.count} entries verified (head ${result.headHash})`);
  console.log('Note: without --head <hash>, this checks the chain inside the file only. It does not detect a truncated end or a full rewrite.');
}
