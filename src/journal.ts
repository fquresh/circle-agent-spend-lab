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

// A JSONL journal where each line stores the SHA-256 hash of the line before it. An edit to a stored line, or a deleted
// or reordered line, breaks the chain at that point, and verifyJournal names the line. The chain shows tampering inside
// the file; it cannot show that the whole file was replaced or that lines were cut from its end.

import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs';
import { dirname } from 'node:path';

export const GENESIS_HASH = 'GENESIS';
const CHAIN_FIELDS = ['prevHash', 'entryHash'] as const;
const TAIL_CHUNK = 64 * 1024;

export type JournalVerification = { ok: true; count: number; headHash: string } | { ok: false; brokenLine: number; reason: string };

// The JSON value that JSON.stringify writes for this input: toJSON applied, undefined properties omitted,
// undefined array items written as null.
function jsonValue(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error('Journal entries must be JSON values');
  return JSON.parse(text);
}

function serialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(serialize).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    // Written by hand: a JavaScript object puts integer-like keys first, whatever order they were added in.
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${serialize(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Deterministic JSON: object keys sorted at every depth, array order kept, and otherwise the same as JSON.stringify.
export function canonicalJson(value: unknown): string {
  return serialize(jsonValue(value));
}

function hashEntry(prevHash: string, payload: unknown): string {
  return createHash('sha256').update(`${prevHash}\n${canonicalJson(payload)}`).digest('hex');
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const blank = (byte: number) => byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09;

// Reads backwards from the end of the file, so the cost of an append does not grow with the journal.
function lastNonEmptyLine(journalPath: string): string | undefined {
  let fd: number;
  try { fd = openSync(journalPath, 'r'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    let position = fstatSync(fd).size; let tail = Buffer.alloc(0);
    while (position > 0) {
      const length = Math.min(TAIL_CHUNK, position); position -= length;
      const chunk = Buffer.alloc(length); readSync(fd, chunk, 0, length, position);
      tail = Buffer.concat([chunk, tail]);
      let end = tail.length; while (end > 0 && blank(tail[end - 1]!)) end -= 1;
      if (end === 0) continue;
      const start = tail.lastIndexOf(0x0a, end - 1);
      if (start >= 0) return tail.subarray(start + 1, end).toString('utf8');
      if (position === 0) return tail.subarray(0, end).toString('utf8');
    }
    return undefined;
  } finally { closeSync(fd); }
}

export function readJournalHeadHash(journalPath: string): string {
  const line = lastNonEmptyLine(journalPath);
  if (line === undefined) return GENESIS_HASH;
  let entry: unknown;
  try { entry = JSON.parse(line); } catch { throw new Error(`Journal ${journalPath} is corrupted: its last line is not valid JSON`); }
  if (!isObject(entry) || typeof entry.entryHash !== 'string' || !entry.entryHash) {
    throw new Error(`Journal ${journalPath} is corrupted: its last line has no entryHash, so it is not part of a hash chain`);
  }
  return entry.entryHash;
}

export function appendJournalEntry(journalPath: string, entry: Record<string, unknown>): { prevHash: string; entryHash: string } {
  const payload = jsonValue(entry);
  if (!isObject(payload)) throw new Error('A journal entry must be a JSON object');
  for (const field of CHAIN_FIELDS) if (field in payload) throw new Error(`A journal entry may not set its own ${field}`);
  mkdirSync(dirname(journalPath), { recursive: true });
  const prevHash = readJournalHeadHash(journalPath);
  const entryHash = hashEntry(prevHash, payload);
  appendFileSync(journalPath, JSON.stringify({ ...payload, prevHash, entryHash }) + '\n', { mode: 0o600 });
  return { prevHash, entryHash };
}

export function verifyJournal(journalPath: string): JournalVerification {
  let text: string;
  try { text = readFileSync(journalPath, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, brokenLine: 0, reason: `Journal ${journalPath} does not exist` };
    throw error;
  }
  return verifyJournalText(text);
}

// The same check on journal text that the caller already read, so a caller that reads the file once checks that copy.
export function verifyJournalText(text: string): JournalVerification {
  let expected = GENESIS_HASH; let count = 0;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!; const brokenLine = index + 1;
    if (!line.trim()) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { return { ok: false, brokenLine, reason: 'Line is not valid JSON' }; }
    if (!isObject(entry)) return { ok: false, brokenLine, reason: 'Line is not a JSON object' };
    const { prevHash, entryHash, ...payload } = entry;
    if (typeof prevHash !== 'string' || typeof entryHash !== 'string') return { ok: false, brokenLine, reason: 'Line has no prevHash or entryHash' };
    if (prevHash !== expected) {
      return { ok: false, brokenLine, reason: `prevHash ${prevHash} does not match the previous entry hash ${expected}; a line before it was changed, removed or reordered` };
    }
    const recomputed = hashEntry(prevHash, payload);
    if (recomputed !== entryHash) return { ok: false, brokenLine, reason: `entryHash does not match the line content (recomputed ${recomputed}); the line was edited` };
    expected = entryHash; count += 1;
  }
  return { ok: true, count, headHash: expected };
}
