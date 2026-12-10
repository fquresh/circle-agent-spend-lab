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

// bun run journal:verify <path> checks every line of a hash-chained journal. Exit 0: the chain is whole. Exit 1: it is not.

import { verifyJournal } from './journal';

const path = process.argv[2];
if (!path) {
  console.error('Usage: bun run journal:verify <path/to/journal.jsonl>');
  process.exit(1);
}
const result = verifyJournal(path);
if (result.ok) {
  console.log(`OK: ${result.count} entries verified (head ${result.headHash})`);
} else {
  console.error(`BROKEN at line ${result.brokenLine}: ${result.reason}`);
  process.exit(1);
}
