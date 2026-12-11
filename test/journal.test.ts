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

import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendJournalEntry, canonicalJson, GENESIS_HASH, readJournalHeadHash, verifyJournal } from '../src/journal';
import { logRefusalBeforeRun, type ApprovalDetails } from '../src/harness';
import { readPolicy, root } from '../src/cli';
import { loadService } from '../src/service';
import { fixtureHarness, FixtureTransport, offlinePolicyPath } from '../evals/fixtures';

const temporary: string[] = [];
afterAll(() => { for (const folder of temporary) rmSync(folder, { recursive: true, force: true }); });
function journalPath(): string {
  const folder = mkdtempSync(join(tmpdir(), 'journal-test-')); temporary.push(folder);
  return join(folder, 'nested', 'journal.jsonl');
}
const lines = (path: string) => readFileSync(path, 'utf8').split('\n').filter(line => line.trim());
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function threeEntries(path: string) {
  return [
    appendJournalEntry(path, { stage: 'complete', outcome: 'quoted', id: 'a' }),
    appendJournalEntry(path, { stage: 'complete', outcome: 'denied', id: 'b', rule: 'price' }),
    appendJournalEntry(path, { stage: 'complete', outcome: 'simulated', id: 'c' }),
  ];
}

test('canonical JSON sorts keys at every depth, keeps array order and omits undefined properties', () => {
  expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: undefined, x: 2 }], c: null } }))
    .toBe('{"a":{"c":null,"d":[3,{"x":2,"z":1}]},"b":1}');
  expect(canonicalJson({ 10: 'ten', 9: 'nine', a: 'a' })).toBe('{"10":"ten","9":"nine","a":"a"}');
  expect(canonicalJson([undefined, 1])).toBe('[null,1]');
  expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
});

test('an empty or missing journal has the genesis head', () => {
  const path = journalPath();
  expect(readJournalHeadHash(path)).toBe(GENESIS_HASH);
  expect(verifyJournal(path)).toEqual({ ok: false, brokenLine: 0, reason: expect.stringContaining('does not exist') });
});

test('appended entries chain from genesis and verify with count and head hash', () => {
  const path = journalPath();
  const [first, second, third] = threeEntries(path);
  expect(first!.prevHash).toBe(GENESIS_HASH);
  expect(second!.prevHash).toBe(first!.entryHash); expect(third!.prevHash).toBe(second!.entryHash);
  expect(first!.entryHash).toBe(sha256(`${GENESIS_HASH}\n${canonicalJson({ stage: 'complete', outcome: 'quoted', id: 'a' })}`));
  expect(first!.entryHash).toMatch(/^[0-9a-f]{64}$/);
  expect(readJournalHeadHash(path)).toBe(third!.entryHash);
  expect(verifyJournal(path)).toEqual({ ok: true, count: 3, headHash: third!.entryHash });
  const stored = JSON.parse(lines(path)[1]!);
  expect(stored).toMatchObject({ id: 'b', rule: 'price', prevHash: first!.entryHash, entryHash: second!.entryHash });
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('an entry may not carry its own chain fields', () => {
  expect(() => appendJournalEntry(journalPath(), { stage: 'x', entryHash: 'forged' })).toThrow('entryHash');
});

test('editing one field on line 2 breaks verification at line 2', () => {
  const path = journalPath(); threeEntries(path);
  const edited = lines(path); const entry = JSON.parse(edited[1]!); entry.outcome = 'paid'; edited[1] = JSON.stringify(entry);
  writeFileSync(path, edited.join('\n') + '\n');
  const result = verifyJournal(path);
  expect(result).toEqual({ ok: false, brokenLine: 2, reason: expect.stringContaining('entryHash') });
});

test('deleting line 2 breaks the prevHash chain at the line that follows it', () => {
  const path = journalPath(); threeEntries(path);
  const kept = lines(path); kept.splice(1, 1);
  writeFileSync(path, kept.join('\n') + '\n');
  expect(verifyJournal(path)).toEqual({ ok: false, brokenLine: 2, reason: expect.stringContaining('prevHash') });
});

test('malformed lines and an unchained head are reported clearly', () => {
  const path = journalPath(); threeEntries(path);
  writeFileSync(path, readFileSync(path, 'utf8') + 'not json\n');
  expect(verifyJournal(path)).toEqual({ ok: false, brokenLine: 4, reason: expect.stringContaining('JSON') });
  expect(() => readJournalHeadHash(path)).toThrow(path);
  const legacy = journalPath(); appendJournalEntry(legacy, { stage: 'x' });
  writeFileSync(legacy, readFileSync(legacy, 'utf8') + '{"stage":"refused_before_run"}\n');
  expect(() => readJournalHeadHash(legacy)).toThrow('entryHash');
  expect(() => appendJournalEntry(legacy, { stage: 'y' })).toThrow('entryHash');
});

test('blank lines are skipped, but line numbers still count them', () => {
  const path = journalPath(); const [, , third] = threeEntries(path);
  writeFileSync(path, readFileSync(path, 'utf8').replace('\n', '\n\n'));
  expect(verifyJournal(path)).toEqual({ ok: true, count: 3, headHash: third!.entryHash });
  const edited = readFileSync(path, 'utf8').split('\n'); edited[3] = edited[3]!.replace('simulated', 'paid');
  writeFileSync(path, edited.join('\n'));
  expect(verifyJournal(path)).toMatchObject({ ok: false, brokenLine: 4 });
});

test('refusals before a run and harness records share one verifiable chain, and approval sees the head hash', async () => {
  const path = journalPath();
  logRefusalBeforeRun(path, 'identity.proof', 'Employee key is missing', '2026-12-10T00:00:00.000Z');
  const service = await loadService('blockrun'); const policy = structuredClone(readPolicy(offlinePolicyPath)); policy.liveEnabled = true;
  const transport = new FixtureTransport(service, 'answer');
  const seen: { details: ApprovalDetails; head: string }[] = [];
  const harness = fixtureHarness({ service, policy, transport, live: true, request: transport.fixture.request, journal: path,
    approve: async (_text, details) => { seen.push({ details, head: readJournalHeadHash(path) }); return true; } });
  expect((await harness.call('quote', 'chat_completion', transport.fixture.input)).outcome).toBe('quoted');
  expect((await harness.call('buy', 'chat_completion', transport.fixture.approvalInput!, 'Research')).outcome).toBe('simulated');
  expect(seen).toHaveLength(1);
  expect(seen[0]!.details.journalHeadHash).toBe(seen[0]!.head);
  expect(seen[0]!.details.journalHeadHash).toBe(JSON.parse(lines(path)[1]!).entryHash);
  const stages = lines(path).map(line => JSON.parse(line).stage);
  expect(stages).toEqual(['refused_before_run', 'complete', 'before_payment', 'complete']);
  expect(JSON.parse(lines(path)[0]!)).toMatchObject({ prevHash: GENESIS_HASH, rule: 'identity.proof', outcome: 'denied' });
  const result = verifyJournal(path);
  expect(result).toEqual({ ok: true, count: 4, headHash: readJournalHeadHash(path) });
  // The approver's copy of the head hash anchors the finished journal, though two entries follow it.
  const anchored = verifyCli(path, '--head', seen[0]!.details.journalHeadHash!);
  expect(anchored.code).toBe(0); expect(anchored.stdout).toContain('--head matches entry 2'); expect(anchored.stdout).toContain('2 entries follow');
});

test('approval details carry no journal head hash when the harness has no journal', async () => {
  const service = await loadService('blockrun'); const policy = structuredClone(readPolicy(offlinePolicyPath)); policy.liveEnabled = true;
  const transport = new FixtureTransport(service, 'answer'); let details: ApprovalDetails | undefined;
  const harness = fixtureHarness({ service, policy, transport, live: true, request: transport.fixture.request, approve: async (_text, given) => { details = given; return true; } });
  await harness.call('buy', 'chat_completion', transport.fixture.approvalInput!, 'Research');
  expect(details).toBeDefined(); expect(details!.journalHeadHash).toBeUndefined();
});

function verifyCli(...args: string[]) {
  const run = Bun.spawnSync(['bun', join(root, 'src/journal-verify.ts'), ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

test('journal:verify CLI exits 0 on a valid journal, 1 on a tampered one and 2 with no argument', () => {
  const path = journalPath(); const [, , third] = threeEntries(path);
  const valid = verifyCli(path);
  expect(valid.code).toBe(0); expect(valid.stdout.split('\n')[0]).toBe(`OK: 3 entries verified (head ${third!.entryHash})`);
  const edited = lines(path); edited[1] = edited[1]!.replace('"denied"', '"paid"'); writeFileSync(path, edited.join('\n') + '\n');
  const broken = verifyCli(path);
  expect(broken.code).toBe(1); expect(broken.stderr).toMatch(/^BROKEN at line 2: /); expect(broken.stdout).toBe('');
  const usage = verifyCli();
  expect(usage.code).toBe(2); expect(usage.stderr).toContain('Usage');
});

test('journal:verify --head passes only when the anchored hash is an entry of the whole chain', () => {
  const path = journalPath(); const [first, second, third] = threeEntries(path);
  const anchored = verifyCli(path, '--head', third!.entryHash);
  expect(anchored.code).toBe(0); expect(anchored.stdout.trim()).toBe(`OK: 3 entries verified (head ${third!.entryHash}), and --head matches entry 3`);
  // The harness appends entries after the approval message, so an earlier anchor passes and says what follows it.
  const earlier = verifyCli(path, '--head', first!.entryHash);
  expect(earlier.code).toBe(0); expect(earlier.stdout).toContain('--head matches entry 1'); expect(earlier.stdout).toContain('2 entries follow');
  const wrong = verifyCli(path, '--head', 'f'.repeat(64));
  expect(wrong.code).toBe(1); expect(wrong.stderr).toMatch(/^BROKEN: head hash mismatch/); expect(wrong.stdout).toBe('');
  // A cut from the end still has a valid chain. Only the anchored hash shows the cut.
  writeFileSync(path, lines(path).slice(0, 2).join('\n') + '\n');
  expect(verifyCli(path).code).toBe(0);
  const truncated = verifyCli(path, '--head', third!.entryHash);
  expect(truncated.code).toBe(1); expect(truncated.stderr).toContain(second!.entryHash);
  writeFileSync(path, '');
  expect(verifyCli(path, '--head', third!.entryHash).code).toBe(1);
  const genesis = verifyCli(path, '--head', 'GENESIS');
  expect(genesis.code).toBe(0); expect(genesis.stdout.split('\n')[0]).toBe('OK: 0 entries verified (head GENESIS)');
  const missingValue = verifyCli(path, '--head');
  expect(missingValue.code).toBe(2); expect(missingValue.stderr).toContain('Usage');
});

test('journal:verify --head fails on a full rewrite with a rebuilt chain', () => {
  const path = journalPath(); const [, second] = threeEntries(path);
  const rewritten = journalPath();
  appendJournalEntry(rewritten, { stage: 'complete', outcome: 'quoted', id: 'a' });
  appendJournalEntry(rewritten, { stage: 'complete', outcome: 'paid', id: 'b', rule: 'price' });
  appendJournalEntry(rewritten, { stage: 'complete', outcome: 'simulated', id: 'c' });
  expect(verifyCli(rewritten).code).toBe(0);
  expect(verifyCli(rewritten, '--head', second!.entryHash).code).toBe(1);
});

test('journal:verify without --head prints a note that it checks the chain only', () => {
  const path = journalPath(); threeEntries(path);
  const plain = verifyCli(path);
  expect(plain.code).toBe(0); expect(plain.stdout.trim().split('\n')).toHaveLength(2);
  expect(plain.stdout).toMatch(/Note: .*--head <hash>.*truncat.*rewrite/);
});

test('an approval on an empty journal anchors on GENESIS, and --head GENESIS passes on the finished journal', async () => {
  const path = journalPath();
  const service = await loadService('blockrun'); const policy = structuredClone(readPolicy(offlinePolicyPath)); policy.liveEnabled = true;
  const transport = new FixtureTransport(service, 'answer'); let anchor: string | undefined;
  const harness = fixtureHarness({ service, policy, transport, live: true, request: transport.fixture.request, journal: path,
    approve: async (_text, details) => { anchor = details.journalHeadHash; return true; } });
  expect((await harness.call('buy', 'chat_completion', transport.fixture.approvalInput!, 'Research')).outcome).toBe('simulated');
  expect(anchor).toBe(GENESIS_HASH);
  expect(lines(path)).toHaveLength(2);
  for (const head of ['GENESIS', 'genesis']) {
    const run = verifyCli(path, '--head', head);
    expect(run.code).toBe(0);
    expect(run.stdout.split('\n')[0]).toBe('OK: 2 entries verified (anchor GENESIS before entry 1; 2 entries follow)');
    expect(run.stderr).toBe('');
  }
});

test('journal:verify --head accepts an uppercase hex hash', () => {
  const path = journalPath(); const [, second] = threeEntries(path);
  const run = verifyCli(path, '--head', second!.entryHash.toUpperCase());
  expect(run.code).toBe(0); expect(run.stdout).toContain('--head matches entry 2');
});

test('journal:verify exits 2 with a clear message when the journal cannot be read', () => {
  const folder = mkdtempSync(join(tmpdir(), 'journal-test-')); temporary.push(folder);
  const missing = verifyCli(join(folder, 'nope.jsonl'));
  expect(missing.code).toBe(2); expect(missing.stdout).toBe('');
  expect(missing.stderr.trim()).toBe(`Cannot read journal ${join(folder, 'nope.jsonl')}: ENOENT`);
  const directory = verifyCli(folder, '--head', 'GENESIS');
  expect(directory.code).toBe(2); expect(directory.stdout).toBe('');
  expect(directory.stderr.trim()).toBe(`Cannot read journal ${folder}: EISDIR`);
});
