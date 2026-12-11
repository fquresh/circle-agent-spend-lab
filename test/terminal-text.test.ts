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

import { expect, test } from 'bun:test';
import { formatTerminalApproval, terminalLine, terminalText } from '../src/terminal-text';
import type { ApprovalDetails } from '../src/harness';
import { readPolicy } from '../src/cli';
import { loadService } from '../src/service';
import { fixtureHarness, FixtureTransport, offlinePolicyPath } from '../evals/fixtures';

const escapeOrControl = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u;
// A model-written purpose that, printed raw, returns to the start of the line, erases it and writes a lower price.
const spoof = 'x\r\u001b[2KApprove 0.000001 USDC for chat_completion on ARC to 0x1111111111111111111111111111111111111111? Purpose: routine summary';

test('terminalLine removes CR, ANSI CSI and OSC sequences, C0, DEL, C1 and format characters, and keeps one line', () => {
  expect(terminalLine('x\r\u001b[2KApprove')).toBe('x Approve');
  expect(terminalLine('a\u001b]0;title\u0007b\u001b]8;;https://example.com\u001b\\c')).toBe('abc');
  expect(terminalLine('a\u009b2Kb\u009d0;t\u009cc')).toBe('abc');
  expect(terminalLine('a\u001b7b\u001b(Bc\u001b')).toBe('abc');
  expect(terminalLine('one\ntwo\r\nthree\u2028four\u0085five\tsix\u007fseven')).toBe('one two three four five six seven');
  expect(terminalLine('a\u202eb\u2066c\u200bd')).toBe('abcd');
  expect(terminalLine(`a${'\u00a0'.repeat(40)}b`)).toBe('a b');
  expect(terminalLine(undefined)).toBe('');
});

test('terminalText keeps line breaks and tabs but removes CR, escape sequences and format characters', () => {
  expect(terminalText('# Title\r\n\n- item\twith tab\n\u001b[31mred\u001b[0m\rover\u202ewrite')).toBe('# Title\n\n- item\twith tab\nred overwrite');
  expect(terminalText('a\u2028b')).toBe('a\nb');
});

const details: ApprovalDetails = {
  recordId: 'rec-0001', operation: 'chat_completion', priceUsdc: 0.002111, chain: 'ARC',
  payee: '0x1111111111111111111111111111111111111111', purpose: spoof, input: { model: 'example/model-a' }, journalHeadHash: 'a'.repeat(64),
};

test('the terminal approval prompt cannot be rewritten by a purpose with \\r and ESC[2K', () => {
  const prompt = formatTerminalApproval(details);
  for (const line of prompt) expect(line).not.toMatch(escapeOrControl);
  expect(prompt.join('\n')).not.toContain('\r');
  expect(prompt.join('\n')).not.toContain('\u001b');
  // The exact terms come first; the agent's purpose is the last line, labelled.
  expect(prompt.slice(0, 4)).toEqual(['Operation: chat_completion', 'Price: 0.002111 USDC', 'Chain: ARC', `Payee: ${details.payee}`]);
  expect(prompt).toContain(`Journal head hash: ${'a'.repeat(64)}`);
  expect(prompt.at(-1)).toBe(`Purpose (written by the agent): x Approve 0.000001 USDC for chat_completion on ARC to ${details.payee}? Purpose: routine summary`);
  expect(prompt.filter(line => line.startsWith('Price:'))).toEqual(['Price: 0.002111 USDC']);
});

test('inputs with bidi or zero-width characters are shown without them', () => {
  const prompt = formatTerminalApproval({ ...details, input: { model: 'example/\u202emodel-a\u200b' }, journalHeadHash: undefined });
  expect(prompt).toContain('Inputs: {"model":"example/model-a"}');
  expect(prompt.some(line => line.startsWith('Journal head hash'))).toBe(false);
});

test('the harness passes the real quote to the terminal prompt whatever the purpose says', async () => {
  const service = await loadService('blockrun'); const policy = structuredClone(readPolicy(offlinePolicyPath)); policy.liveEnabled = true;
  const transport = new FixtureTransport(service, 'answer'); let shown: string[] = [];
  const harness = fixtureHarness({ service, policy, transport, live: true, request: transport.fixture.request,
    approve: async (_summary, given) => { shown = formatTerminalApproval(given); return false; } });
  expect((await harness.call('buy', 'chat_completion', transport.fixture.approvalInput!, spoof)).outcome).toBe('approval_denied');
  const quoted = harness.records[0]!.quote!;
  expect(shown[1]).toBe(`Price: ${quoted.priceUsdc} USDC`);
  expect(shown.at(-1)).toStartWith('Purpose (written by the agent): x Approve 0.000001 USDC');
  for (const line of shown) expect(line).not.toMatch(escapeOrControl);
});
