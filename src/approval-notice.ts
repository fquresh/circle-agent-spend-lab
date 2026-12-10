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

// Says at startup when the policy lets no purchase reach the approval step.
// Same predicate as the web chat's approvalReachable in src/web.ts.
import { authorize, type Policy } from './policy';
import { micro } from './types';

// True when some authorized operation of the given sellers has a cap above the approval threshold.
// An operation without maxUsdc uses limits.perRequestUsdc as its cap.
export function isApprovalReachable(policy: Policy, sellers: readonly string[]): boolean {
  const { limits } = policy;
  return sellers.some(id => Object.values(authorize(policy, id).operations)
    .some(rule => micro(rule.maxUsdc ?? limits.perRequestUsdc) > micro(limits.approvalAboveUsdc)));
}

// One line for the terminal, or undefined when a purchase can reach the approval step.
export function formatApprovalNotice(policy: Policy, sellers: readonly string[]): string | undefined {
  if (isApprovalReachable(policy, sellers)) return undefined;
  return `Note: no purchase can reach the approval step with this policy. Every authorized operation cap is at or below approvalAboveUsdc (${policy.limits.approvalAboveUsdc} USDC), so a dearer quote is refused by its cap first.`;
}
