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

// An out-of-band approver: the harness asks a person on a separate Telegram bot chat, and only a tap from one
// allowlisted Telegram user decides. It has no dependencies beyond fetch and node:crypto. Every failure denies.
// Pass it to the harness as `approve`. The bot token stays in this closure and never goes into a message or an error.
import { randomBytes } from 'node:crypto';
import type { ApprovalDetails } from '../src/harness';

export type TelegramApprovalDetails = ApprovalDetails;
export type TelegramApprove = (description: string, details: TelegramApprovalDetails) => Promise<boolean>;

export interface TelegramApproverConfig {
  botToken: string;
  // Numeric ids. A channel name such as @example cannot match the chat id in a button tap, so it is refused.
  chatId: string | number;
  allowedUserId: string | number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

const messageLimit = 4096; // Telegram's limit for one message text.
const purposeLimit = 240;
const callbackAnswerMs = 5_000;

// The model writes purpose, so a value can hold newlines that try to add false terms under the real ones.
// Each run of control characters (C0, DEL, C1) and Unicode line or paragraph separators becomes one space.
// Format characters (Unicode Cf: bidi overrides and isolates, zero-width characters) are removed, so a value
// cannot reorder its text or hide characters. Each run of white space, no-break space included, becomes one
// space, so a value cannot pad a false term to the start of a wrapped line.
const controlRun = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const formatChar = /\p{Cf}/gu;
const spaceRun = /[\s\u00a0]+/g;
export function oneLine(value: unknown, limit?: number): string {
  const text = String(value ?? '').replace(controlRun, ' ').replace(formatChar, '').replace(spaceRun, ' ').trim();
  return limit !== undefined && text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

// The exact terms come first, so a long harness summary can never push them out of the message.
// Every value is one line, so no field can add a line that looks like another term.
export function formatTelegramApprovalMessage(description: string, details: TelegramApprovalDetails, nonce: string, expiresAtIso: string): string {
  const head = [
    'Payment approval request',
    '',
    `Operation: ${oneLine(details.operation)}`,
    `Price: ${oneLine(details.priceUsdc)} USDC`,
    `Chain: ${oneLine(details.chain)}`,
    `Payee: ${oneLine(details.payee)}`,
    `Purpose (written by the agent): ${oneLine(details.purpose, purposeLimit)}`,
    `Record ID: ${oneLine(details.recordId)}`,
    ...(details.journalHeadHash ? [
      `Journal head hash: ${oneLine(details.journalHeadHash)}`,
      'This hash anchors the local hash-chained journal. This chat keeps a copy off the machine.',
    ] : []),
    `Expires: ${oneLine(expiresAtIso)}`,
    `Request nonce: ${oneLine(nonce)}`,
    '',
    'Tap Approve only if these terms are correct. No answer before the expiry time means Deny.',
  ].join('\n');
  // The harness summary repeats the purpose, so it is also one line.
  const summary = oneLine(description);
  const label = '\n\nHarness summary:\n';
  const room = messageLimit - head.length - label.length;
  if (!summary || room < 40) return head;
  return head + label + (summary.length > room ? `${summary.slice(0, room - 3)}...` : summary);
}

function numericId(value: unknown, name: string): string {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (!text) throw new Error(`Telegram approver needs ${name}`);
  if (!/^-?\d+$/.test(text)) throw new Error(`Telegram approver ${name} must be a numeric Telegram id`);
  return text;
}
function duration(value: number | undefined, fallback: number, name: string): number {
  const ms = value ?? fallback;
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Telegram approver ${name} must be a positive number of milliseconds`);
  return ms;
}

interface CallbackQuery { id?: unknown; from?: { id?: unknown }; data?: unknown; message?: { chat?: { id?: unknown } } }
interface Update { update_id?: unknown; callback_query?: CallbackQuery }

export function createTelegramApprover(config: TelegramApproverConfig): TelegramApprove {
  if (typeof config.botToken !== 'string' || !config.botToken.trim()) throw new Error('Telegram approver needs botToken');
  const botToken = config.botToken.trim();
  const chatId = numericId(config.chatId, 'chatId');
  const allowedUserId = numericId(config.allowedUserId, 'allowedUserId');
  const timeoutMs = duration(config.timeoutMs, 60_000, 'timeoutMs');
  const pollIntervalMs = duration(config.pollIntervalMs, 1_000, 'pollIntervalMs');
  const apiBaseUrl = (config.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;

  // Each recordId gets one request. It is claimed before the message goes out, so a replay or a concurrent
  // duplicate fails closed even when the first request timed out or failed.
  const decided = new Set<string>();
  // Open requests by nonce. One poller reads updates for all of them, so concurrent requests do not consume
  // each other's taps when the offset advances.
  const waiting = new Map<string, (approved: boolean) => void>();
  let offset: number | undefined;
  let polling = false;

  // Errors name only the method and status. The request URL holds the token, so it never appears in an error.
  async function call<T>(method: string, body: Record<string, unknown>, limitMs: number): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(`${apiBaseUrl}/bot${botToken}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, limitMs)),
      });
    } catch { throw new Error(`Telegram ${method} request failed`); }
    const payload = await response.json().catch(() => undefined) as { ok?: unknown; result?: T } | undefined;
    if (!response.ok || payload?.ok !== true) throw new Error(`Telegram ${method} failed with HTTP ${response.status}`);
    return payload.result as T;
  }

  function handle(query: CallbackQuery): void {
    if (String(query.from?.id) !== allowedUserId) return;
    if (String(query.message?.chat?.id) !== chatId) return;
    const match = /^(approve|deny):([0-9a-f]{16})$/.exec(typeof query.data === 'string' ? query.data : '');
    const settle = match ? waiting.get(match[2]!) : undefined;
    if (!match || !settle) return;
    const approved = match[1] === 'approve';
    // Best effort: it only stops the spinner on the button. The decision does not wait for it.
    if (typeof query.id === 'string') void call('answerCallbackQuery', { callback_query_id: query.id, text: approved ? 'Approved' : 'Denied' }, callbackAnswerMs).catch(() => {});
    settle(approved);
  }

  async function poll(): Promise<void> {
    polling = true;
    try {
      while (waiting.size) {
        try {
          const updates = await call<unknown>('getUpdates', { ...(offset === undefined ? {} : { offset }), timeout: 0, allowed_updates: ['callback_query'] }, timeoutMs);
          if (!Array.isArray(updates)) throw new Error('Telegram getUpdates returned no list');
          for (const update of updates as Update[]) {
            if (typeof update.update_id === 'number') offset = Math.max(offset ?? 0, update.update_id + 1);
            if (update.callback_query) handle(update.callback_query);
          }
        } catch {
          for (const settle of [...waiting.values()]) settle(false);
        }
        if (waiting.size) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      }
    } finally { polling = false; }
  }

  return async (description, details) => {
    const recordId = details?.recordId;
    if (typeof recordId !== 'string' || !recordId || decided.has(recordId)) return false;
    decided.add(recordId);
    const nonce = randomBytes(8).toString('hex');
    const deadline = Date.now() + timeoutMs;
    try {
      await call('sendMessage', {
        chat_id: chatId,
        text: formatTelegramApprovalMessage(description, details, nonce, new Date(deadline).toISOString()),
        reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: `approve:${nonce}` }, { text: 'Deny', callback_data: `deny:${nonce}` }]] },
      }, deadline - Date.now());
    } catch { return false; }
    if (Date.now() >= deadline) return false;
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => settle(false), deadline - Date.now());
      function settle(approved: boolean): void {
        if (waiting.get(nonce) !== settle) return;
        clearTimeout(timer); waiting.delete(nonce); resolve(approved);
      }
      waiting.set(nonce, settle);
      if (!polling) void poll();
    });
  };
}

// Offline dry run for the command line. A scripted Telegram API replaces the network: it prints what the bot
// would send and taps Approve as the allowlisted user. The token is read but never printed or sent anywhere.
export const telegramUsage = [
  'Telegram approver dry run (offline: it sends nothing to Telegram).',
  'Set these environment variables:',
  '  TELEGRAM_BOT_TOKEN        token of the approval bot',
  '  TELEGRAM_CHAT_ID          numeric id of the chat with that bot',
  '  TELEGRAM_ALLOWED_USER_ID  numeric Telegram user id that may approve',
  'Then run: bun examples/telegram-approver.ts',
].join('\n');

export async function runTelegramDryRun(env: Record<string, string | undefined>, log: (line: string) => void): Promise<boolean | undefined> {
  const botToken = env.TELEGRAM_BOT_TOKEN, chatId = env.TELEGRAM_CHAT_ID, allowedUserId = env.TELEGRAM_ALLOWED_USER_ID;
  if (!botToken || !chatId || !allowedUserId) { log(telegramUsage); return undefined; }
  let nonce = '';
  const scripted = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); const method = url.slice(url.lastIndexOf('/') + 1);
    const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string; reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
    const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
    if (method === 'sendMessage') {
      nonce = body.reply_markup?.inline_keyboard[0]?.[0]?.callback_data.split(':')[1] ?? '';
      log(`[dry run] sendMessage to chat ${chatId}:\n${body.text}\n[dry run] buttons: Approve, Deny`);
      return reply({ message_id: 1, chat: { id: Number(chatId) } });
    }
    if (method === 'getUpdates') {
      log(`[dry run] getUpdates: user ${allowedUserId} taps Approve`);
      return reply([{ update_id: 1, callback_query: { id: 'dry-run', from: { id: Number(allowedUserId) }, data: `approve:${nonce}`, message: { message_id: 1, chat: { id: Number(chatId) } } } }]);
    }
    log(`[dry run] ${method}`);
    return reply(true);
  }) as typeof fetch;
  const approve = createTelegramApprover({ botToken, chatId, allowedUserId, timeoutMs: 5_000, pollIntervalMs: 50, fetchImpl: scripted });
  const details: TelegramApprovalDetails = {
    recordId: 'dry-run-0001', operation: 'chat_completion', priceUsdc: 0.0125, chain: 'ARC-TESTNET',
    payee: '0x00000000000000000000000000000000000000aa', purpose: 'Summarise a public research note',
    input: { model: 'example/model-a' }, journalHeadHash: '0'.repeat(64),
  };
  const approved = await approve(`Approve ${details.priceUsdc} USDC for ${details.operation} on ${details.chain} to ${details.payee}? Purpose: ${details.purpose}`, details);
  log(`[dry run] decision: ${approved ? 'approved' : 'denied'}`);
  return approved;
}

if (import.meta.main) {
  try { await runTelegramDryRun(process.env, line => console.log(line)); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Telegram approver dry run failed'); process.exitCode = 1; }
}
