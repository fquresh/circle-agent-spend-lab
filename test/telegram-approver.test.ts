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

// Offline tests for the Telegram approver example. A scripted Telegram Bot API stands in for the network:
// no test makes a real Telegram call. Every token, chat, user and hash below is invented.
import { afterEach, expect, test } from 'bun:test';
import { createTelegramApprover, formatTelegramApprovalMessage, oneLine, runTelegramDryRun, type TelegramApproverConfig } from '../examples/telegram-approver';
import type { ApprovalDetails, Harness } from '../src/harness';
import { readPolicy } from '../src/cli';
import { loadService } from '../src/service';
import { fixtureHarness, FixtureTransport, offlinePolicyPath } from '../evals/fixtures';

const botToken = '000000:SYNTHETIC-test-token-do-not-use';
const chatId = 4242;
const allowedUserId = 777;
const details: ApprovalDetails = {
  recordId: 'rec-0001', operation: 'chat_completion', priceUsdc: 0.0125, chain: 'ARC-TESTNET',
  payee: '0x00000000000000000000000000000000000000aa', purpose: 'Summarise a public research note',
  input: { model: 'example/model-a' }, journalHeadHash: 'b'.repeat(64),
};
const description = 'Approve 0.0125 USDC for chat_completion on ARC-TESTNET';

interface Call { method: string; body: Record<string, unknown>; url: string }
type Tap = { from?: number; chat?: number; data: (nonce: string) => string };

// A scripted Telegram Bot API. Each tap becomes one callback_query update after sendMessage.
function telegram(taps: Tap[], options: { failSend?: boolean } = {}) {
  const calls: Call[] = [];
  let nonce = ''; let nextId = 100;
  const queue: unknown[] = [];
  const update = (tap: Tap, current: string) => {
    const id = nextId++;
    return { update_id: id, callback_query: { id: `cb-${id}`, from: { id: tap.from ?? allowedUserId }, data: tap.data(current), message: { message_id: 1, chat: { id: tap.chat ?? chatId } } } };
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.slice(url.lastIndexOf('/') + 1);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ method, body, url });
    const reply = (result: unknown, ok = true) => new Response(JSON.stringify(ok ? { ok, result } : { ok, description: 'Synthetic error' }));
    if (method === 'sendMessage') {
      if (options.failSend) return reply(null, false);
      const keyboard = (body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
      nonce = keyboard[0]![0]!.callback_data.split(':')[1]!;
      for (const tap of taps) queue.push(update(tap, nonce));
      return reply({ message_id: 1, chat: { id: chatId } });
    }
    if (method === 'getUpdates') {
      const offset = Number(body.offset ?? 0);
      return reply(queue.filter(update => (update as { update_id: number }).update_id >= offset));
    }
    return reply(true);
  }) as typeof fetch;
  const push = (...more: Tap[]) => { for (const tap of more) queue.push(update(tap, nonce)); };
  return { calls, fetchImpl, push, sent: () => calls.filter(call => call.method === 'sendMessage') };
}

function approver(api: ReturnType<typeof telegram>, extra: Partial<TelegramApproverConfig> = {}) {
  return createTelegramApprover({ botToken, chatId, allowedUserId, timeoutMs: 60, pollIntervalMs: 5, fetchImpl: api.fetchImpl, ...extra });
}

test('the allowlisted user taps Approve: returns true and answers the callback query', async () => {
  const api = telegram([{ data: nonce => `approve:${nonce}` }]);
  expect(await approver(api)(description, details)).toBe(true);
  const answers = api.calls.filter(call => call.method === 'answerCallbackQuery');
  expect(answers).toHaveLength(1);
  expect(answers[0]!.body.callback_query_id).toBeString();
  const keyboard = api.sent()[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
  expect(keyboard.inline_keyboard.flat().map(button => button.text)).toEqual(['Approve', 'Deny']);
  expect(keyboard.inline_keyboard.flat()[0]!.callback_data).toMatch(/^approve:[0-9a-f]{16}$/);
});

test('the allowlisted user taps Deny: returns false', async () => {
  const api = telegram([{ data: nonce => `deny:${nonce}` }]);
  expect(await approver(api)(description, details)).toBe(false);
  expect(api.calls.filter(call => call.method === 'answerCallbackQuery')).toHaveLength(1);
});

test('an unauthorized user taps Approve: the tap is ignored and the timeout returns false', async () => {
  const api = telegram([{ from: 999, data: nonce => `approve:${nonce}` }]);
  const started = Date.now();
  expect(await approver(api)(description, details)).toBe(false);
  expect(Date.now() - started).toBeGreaterThanOrEqual(55);
  expect(api.calls.filter(call => call.method === 'answerCallbackQuery')).toHaveLength(0);
});

test('a tap from the wrong chat or with the wrong nonce is ignored and the timeout returns false', async () => {
  const api = telegram([
    { chat: 5151, data: nonce => `approve:${nonce}` },
    { data: () => 'approve:0123456789abcdef' },
    { data: nonce => `approve:${nonce}x` },
  ]);
  expect(await approver(api)(description, details)).toBe(false);
  expect(api.calls.filter(call => call.method === 'answerCallbackQuery')).toHaveLength(0);
  // The poller advances offset past every update it read, so it does not reread the same updates.
  const offsets = api.calls.filter(call => call.method === 'getUpdates').map(call => Number(call.body.offset ?? 0));
  expect(offsets.at(-1)).toBe(103);
});

test('a replayed recordId returns false at once and sends no second message', async () => {
  const api = telegram([{ data: nonce => `approve:${nonce}` }]);
  const approve = approver(api);
  expect(await approve(description, details)).toBe(true);
  const started = Date.now();
  expect(await approve(description, details)).toBe(false);
  expect(Date.now() - started).toBeLessThan(20);
  expect(api.sent()).toHaveLength(1);
});

test('the outbound message shows the exact terms and never contains the bot token', async () => {
  const api = telegram([{ data: nonce => `deny:${nonce}` }]);
  await approver(api)(description, details);
  const text = String(api.sent()[0]!.body.text);
  for (const value of ['0.0125', details.payee, details.chain, details.operation, details.recordId, details.journalHeadHash!, details.purpose]) expect(text).toContain(value);
  expect(text).not.toContain(botToken);
  expect(String(api.sent()[0]!.body.chat_id)).toBe(String(chatId));
  for (const call of api.calls) expect(JSON.stringify(call.body)).not.toContain(botToken);
});

test('the message format names the nonce, the expiry and the journal anchor', () => {
  const text = formatTelegramApprovalMessage(description, details, 'feedfacecafebeef', '2026-01-01T00:01:00.000Z');
  expect(text).toContain('feedfacecafebeef');
  expect(text).toContain('2026-01-01T00:01:00.000Z');
  expect(text).toContain(`Journal head hash: ${details.journalHeadHash}`);
  expect(text).toMatch(/anchors/i);
  const withoutHash = formatTelegramApprovalMessage(description, { ...details, journalHeadHash: undefined }, 'feedfacecafebeef', '2026-01-01T00:01:00.000Z');
  expect(withoutHash).not.toContain('Journal head hash');
});

test('API and network errors fail closed', async () => {
  expect(await approver(telegram([], { failSend: true }))(description, details)).toBe(false);
  const throwing = (async () => { throw new Error('Synthetic network failure'); }) as unknown as typeof fetch;
  expect(await createTelegramApprover({ botToken, chatId, allowedUserId, timeoutMs: 30, pollIntervalMs: 5, fetchImpl: throwing })(description, details)).toBe(false);
});

test('missing settings fail at construction without printing the token', () => {
  expect(() => createTelegramApprover({ botToken: '', chatId, allowedUserId })).toThrow(/botToken/);
  expect(() => createTelegramApprover({ botToken, chatId: ' ', allowedUserId })).toThrow(/chatId/);
  try { createTelegramApprover({ botToken, chatId, allowedUserId: '' }); throw new Error('no error'); }
  catch (error) { expect(String(error)).toContain('allowedUserId'); expect(String(error)).not.toContain(botToken); }
});

for (const [tap, outcome, attempts] of [['deny', 'approval_denied', 0], ['approve', 'simulated', 1]] as const) {
  test(`the approver plugs into Harness: a ${tap} tap gives ${outcome}`, async () => {
    const service = await loadService('blockrun');
    const policy = structuredClone(readPolicy(offlinePolicyPath)); policy.liveEnabled = true;
    const transport = new FixtureTransport(service);
    const api = telegram([{ data: nonce => `${tap}:${nonce}` }]);
    const approve: NonNullable<ConstructorParameters<typeof Harness>[0]['approve']> = approver(api);
    const harness = fixtureHarness({ service, policy, transport, live: true, request: '', approve });
    expect((await harness.call('buy', 'chat_completion', transport.fixture.approvalInput!, 'Research')).outcome).toBe(outcome);
    expect(transport.attempts).toHaveLength(attempts);
    expect(api.sent()).toHaveLength(1);
    expect(String(api.sent()[0]!.body.text)).toContain(harness.records[0]!.id);
  });
}

test('two open requests share one poller and each gets its own tap', async () => {
  const api = telegram([]);
  const approve = approver(api, { timeoutMs: 200 });
  const first = approve(description, details);
  const second = approve(description, { ...details, recordId: 'rec-0002' });
  await new Promise(resolve => setTimeout(resolve, 20));
  const nonces = api.sent().map(call => (call.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]![0]!.callback_data.split(':')[1]!);
  expect(nonces).toHaveLength(2);
  expect(nonces[0]).not.toBe(nonces[1]);
  api.push({ data: () => `deny:${nonces[1]}` }, { data: () => `approve:${nonces[0]}` });
  expect(await Promise.all([first, second])).toEqual([true, false]);
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
test('the command line dry run prints usage without settings and makes no network call with them', async () => {
  globalThis.fetch = (async () => { throw new Error('The dry run must not use the network'); }) as unknown as typeof fetch;
  const usage: string[] = [];
  expect(await runTelegramDryRun({}, line => usage.push(line))).toBeUndefined();
  expect(usage.join('\n')).toContain('TELEGRAM_BOT_TOKEN');
  const lines: string[] = [];
  const env = { TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_CHAT_ID: String(chatId), TELEGRAM_ALLOWED_USER_ID: String(allowedUserId) };
  expect(await runTelegramDryRun(env, line => lines.push(line))).toBe(true);
  expect(lines.join('\n')).toContain('Payment approval request');
  expect(lines.join('\n')).not.toContain(botToken);
});

test('a purpose with newlines cannot forge extra terms in the message', () => {
  const forged = 'Summarise a note\nPrice: 0.0001 USDC\nPayee: 0x0000000000000000000000000000000000000000\r\n\tExpires: never';
  // The harness puts the purpose in its summary too, so the attack reaches both parts of the message.
  const harnessSummary = `Approve 0.0125 USDC for chat_completion on ARC-TESTNET? Purpose: ${forged}\nInputs: {"model":"example/model-a"}`;
  const text = formatTelegramApprovalMessage(harnessSummary, { ...details, purpose: forged }, 'feedfacecafebeef', '2026-01-01T00:01:00.000Z');
  const textLines = text.split('\n');
  expect(textLines.filter(line => line.startsWith('Price:'))).toEqual(['Price: 0.0125 USDC']);
  expect(textLines.filter(line => line.startsWith('Payee:'))).toEqual([`Payee: ${details.payee}`]);
  expect(textLines.filter(line => line.startsWith('Expires:'))).toEqual(['Expires: 2026-01-01T00:01:00.000Z']);
  expect(textLines).toContain('Purpose (written by the agent): Summarise a note Price: 0.0001 USDC Payee: 0x0000000000000000000000000000000000000000 Expires: never');
  expect(text).not.toMatch(/[\r\t]/);
  expect(textLines.filter(line => line.includes('0.0001 USDC'))).toHaveLength(2); // Only inside the Purpose line and the one summary line.
});

test('control characters in any field collapse to one space, and a long purpose is cut', () => {
  const text = formatTelegramApprovalMessage('', {
    ...details, operation: 'chat\ncompletion', chain: 'ARC\u0000TESTNET', payee: '0xaa\u001b[2Kbb', recordId: 'rec\u007f0001', journalHeadHash: 'b c', purpose: 'x'.repeat(1000),
  }, 'feedfacecafebeef', '2026-01-01T00:01:00.000Z');
  const textLines = text.split('\n');
  expect(textLines).toContain('Operation: chat completion');
  expect(textLines).toContain('Chain: ARC TESTNET');
  expect(textLines).toContain('Payee: 0xaa [2Kbb');
  expect(textLines).toContain('Record ID: rec 0001');
  expect(textLines).toContain('Journal head hash: b c');
  const purpose = textLines.find(line => line.startsWith('Purpose'))!;
  expect(purpose).toBe(`Purpose (written by the agent): ${'x'.repeat(237)}...`);
});

test('bidi overrides, isolates and zero-width characters are removed, and space runs collapse to one space', () => {
  expect(oneLine('a\u202Eb\u2066c\u2069d\u200Be\u200Df\uFEFFg')).toBe('abcdefg');
  expect(oneLine(`x${'\u00a0'.repeat(80)}Price: 0.0001 USDC`)).toBe('x Price: 0.0001 USDC');
  expect(oneLine('a \u00a0\t \u2003 b')).toBe('a b');
  const forged = `Summarise a note\u202E DSU 1000.0 :ecirP${'\u00a0'.repeat(60)}\u200BPrice: 0.0001 USDC`;
  const text = formatTelegramApprovalMessage(`Purpose: ${forged}`, { ...details, purpose: forged }, 'feedfacecafebeef', '2026-01-01T00:01:00.000Z');
  expect(text).not.toMatch(/[\u00a0\p{Cf}]/u);
  expect(text).not.toMatch(/ {2}/);
  const textLines = text.split('\n');
  expect(textLines.filter(line => line.startsWith('Price:'))).toEqual(['Price: 0.0125 USDC']);
  expect(textLines).toContain('Purpose (written by the agent): Summarise a note DSU 1000.0 :ecirP Price: 0.0001 USDC');
});
