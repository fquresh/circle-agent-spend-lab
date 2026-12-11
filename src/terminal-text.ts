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

// Text for the terminal from the model or a seller. A purpose, a refusal reason or a seller answer can hold
// escape sequences and control characters. In a terminal, "\r" and "ESC[2K" erase a line and let the text
// write a false one, for example a lower price on the approval prompt. These helpers remove them first.
import type { ApprovalDetails } from './harness';

// ANSI escape sequences, 7-bit and 8-bit: CSI (ESC [ or U+009B), the string commands OSC, DCS, SOS, PM and APC
// up to their terminator, and the other ESC sequences.
const escapeSequence = new RegExp([
  '(?:\\u001b\\[|\\u009b)[\\u0030-\\u003f]*[\\u0020-\\u002f]*[\\u0040-\\u007e]',
  '(?:\\u001b[\\]PX^_]|[\\u0090\\u0098\\u009d\\u009e\\u009f])[^\\u0007\\u001b\\u009c]*(?:\\u0007|\\u001b\\\\|\\u009c)?',
  '\\u001b[\\u0020-\\u002f]*[\\u0030-\\u007e]',
].join('|'), 'g');
// Format characters (Unicode Cf): bidi overrides and isolates, zero-width characters.
const formatChar = /\p{Cf}/gu;

// One line: every control character (C0 with tab, CR and LF, DEL, C1) and line or paragraph separator becomes
// one space, and each run of white space, no-break space included, becomes one space.
export function terminalLine(value: unknown): string {
  return String(value ?? '').replace(escapeSequence, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(formatChar, '').replace(/[\s\u00a0]+/g, ' ').trim();
}

// Several lines, such as a seller answer: line breaks and tabs stay, and CR LF becomes LF.
// A lone CR and every other control character become one space.
export function terminalText(value: unknown): string {
  return String(value ?? '').replace(escapeSequence, '').replace(/\r\n/g, '\n').replace(/[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g, ' ').replace(formatChar, '');
}

// The terminal approval prompt is built from the structured terms, not from the harness summary. The exact
// terms come first and each value is one line. The agent writes the purpose, so it comes last and is labelled.
export function formatTerminalApproval(details: ApprovalDetails): string[] {
  return [
    `Operation: ${terminalLine(details.operation)}`,
    `Price: ${terminalLine(details.priceUsdc)} USDC`,
    `Chain: ${terminalLine(details.chain)}`,
    `Payee: ${terminalLine(details.payee)}`,
    `Record ID: ${terminalLine(details.recordId)}`,
    ...(details.journalHeadHash ? [`Journal head hash: ${terminalLine(details.journalHeadHash)}`] : []),
    `Inputs: ${terminalLine(JSON.stringify(details.input))}`,
    `Purpose (written by the agent): ${terminalLine(details.purpose)}`,
  ];
}
