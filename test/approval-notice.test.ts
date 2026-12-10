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

import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { readPolicy, root } from '../src/cli';
import type { Policy } from '../src/policy';
import { formatApprovalNotice, isApprovalReachable } from '../src/approval-notice';
import { offlinePolicyPath } from '../evals/fixtures';

const shipped = readPolicy(join(root, 'policy.json'));
const offline = readPolicy(offlinePolicyPath);
const payee = '0x1111111111111111111111111111111111111111';

// A synthetic policy: each seller maps to its operations' caps (undefined omits maxUsdc).
function policyWith(limits: { perRequestUsdc: number; approvalAboveUsdc: number }, sellers: Record<string, Record<string, number | undefined>>): Policy {
  return {
    buyer: 'ExampleCo finance and operations team', liveEnabled: false,
    limits: { sessionUsdc: 0.5, maxPurchases: 10, ...limits },
    services: Object.fromEntries(Object.entries(sellers).map(([id, operations]) => [id, {
      chain: 'ARC', payees: [payee], scope: {},
      operations: Object.fromEntries(Object.entries(operations).map(([name, maxUsdc]) => [name, maxUsdc === undefined ? {} : { maxUsdc }])),
    }])),
  };
}

test('shipped policy: no blockrun purchase can reach the approval step', () => {
  expect(isApprovalReachable(shipped, ['blockrun'])).toBe(false);
  const notice = formatApprovalNotice(shipped, ['blockrun']);
  expect(notice).toBeString();
  expect(notice!.length).toBeGreaterThan(0);
  expect(notice).not.toContain('\n');
  expect(notice).toContain('approvalAboveUsdc');
  expect(notice).toContain(String(shipped.limits.approvalAboveUsdc));
  expect(notice!.toLowerCase()).not.toContain('bug');
});

test('offline policy: blockrun can reach the approval step, so there is no notice', () => {
  expect(isApprovalReachable(offline, ['blockrun'])).toBe(true);
  expect(formatApprovalNotice(offline, ['blockrun'])).toBeUndefined();
});

test('an operation without maxUsdc falls back to perRequestUsdc', () => {
  const above = policyWith({ perRequestUsdc: 0.05, approvalAboveUsdc: 0.04 }, { seller: { op: undefined } });
  expect(isApprovalReachable(above, ['seller'])).toBe(true);
  expect(formatApprovalNotice(above, ['seller'])).toBeUndefined();
  const equal = policyWith({ perRequestUsdc: 0.04, approvalAboveUsdc: 0.04 }, { seller: { op: undefined } });
  expect(isApprovalReachable(equal, ['seller'])).toBe(false);
  expect(formatApprovalNotice(equal, ['seller'])).toContain('0.04');
});

test('one seller with a cap above the threshold makes approval reachable', () => {
  const policy = policyWith({ perRequestUsdc: 0.01, approvalAboveUsdc: 0.04 }, {
    low: { a: 0.01, b: 0.04 },
    high: { c: 0.02, d: 0.05 },
  });
  expect(isApprovalReachable(policy, ['low'])).toBe(false);
  expect(isApprovalReachable(policy, ['high'])).toBe(true);
  expect(isApprovalReachable(policy, ['low', 'high'])).toBe(true);
  expect(formatApprovalNotice(policy, ['low', 'high'])).toBeUndefined();
});
