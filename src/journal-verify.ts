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
// Exit 0: the chain is whole, and --head, when given, is the entryHash of one of its entries. Exit 1: it is not.
// The chain has no key, so a cut from the end or a full rewrite still gives a whole chain. A head hash that is kept
// outside this machine, such as the one in each Telegram approval message, shows those changes up to that entry.
// The harness appends entries after it sends the approval message, so the anchor need not be the last entry.

import { readFileSync } from 'node:fs';
import { verifyJournal } from './journal';

const usage = 'Usage: bun run journal:verify <path/to/journal.jsonl> [--head <expectedHeadHash>]';
const args = process.argv.slice(2);
let path: string | undefined;
let expectedHead: string | undefined;
for (let index = 0; index < args.length; index++) {
  const arg = args[index]!;
  if (arg === '--head') {
    const value = args[++index];
    if (!value || value.startsWith('--') || expectedHead !== undefined) { console.error(usage); process.exit(1); }
    expectedHead = value;
  } else if (arg.startsWith('--') || path !== undefined) {
    console.error(usage); process.exit(1);
  } else {
    path = arg;
  }
}
if (!path) { console.error(usage); process.exit(1); }

const result = verifyJournal(path);
if (!result.ok) {
  console.error(`BROKEN at line ${result.brokenLine}: ${result.reason}`);
  process.exit(1);
}
if (expectedHead !== undefined) {
  // The chain is whole here, so every non-blank line is a JSON entry with an entryHash.
  const hashes = readFileSync(path, 'utf8').split('\n').filter(line => line.trim())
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
