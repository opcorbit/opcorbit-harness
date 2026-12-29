import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OPEN_BETS,
  DEFAULT_POLICY_CONFLICTS,
  canUnlockPlanBuild,
  classifyWorkLane,
  getConflictEvalsSummary,
  resolvePolicyConflict,
} from './lane-router-logic.ts';

const fastInput = {
  experienceUnverified: false,
  exploresNewInteraction: false,
  hasBusinessTradeoffs: false,
  changesExternalContract: false,
  canRollBackInSeconds: true,
};

const matrix = [
  ['满足快车道三个条件', {}, 'fast'],
  ['体验未验证', { experienceUnverified: true }, 'prototype'],
  ['属于新交互探索', { exploresNewInteraction: true }, 'prototype'],
  ['有业务取舍', { hasBusinessTradeoffs: true }, 'hardened'],
  ['改外部契约', { changesExternalContract: true }, 'hardened'],
  ['无法低风险秒回滚', { canRollBackInSeconds: false }, 'hardened'],
  ['体验待验证且有业务取舍', { experienceUnverified: true, hasBusinessTradeoffs: true }, 'prototype'],
  ['新交互探索且改外部契约', { exploresNewInteraction: true, changesExternalContract: true }, 'prototype'],
];

for (const [name, overrides, lane] of matrix) {
  test(`三通道矩阵 · ${name}`, () => {
    const decision = classifyWorkLane({ ...fastInput, ...overrides });
    assert.equal(decision.lane, lane);
    assert.ok(decision.requiredArtifacts.length > 0);
    assert.ok(decision.reviewMinutes[0] > 0);
    assert.ok(decision.reviewMinutes[0] <= decision.reviewMinutes[1]);
    assert.ok(decision.cannotSkipReasons.length > 0);
  });
}

for (const risk of ['funds', 'permissions', 'authentication', 'data-migration', 'cross-module', 'validated-prototype-promotion', 'sensitive-operation']) {
  test(`高危一票升舱 · ${risk}`, () => {
    for (const input of [fastInput, { ...fastInput, experienceUnverified: true, exploresNewInteraction: true }]) {
      const decision = classifyWorkLane({ ...input, highRisk: [risk] });
      assert.equal(decision.lane, 'hardened');
      assert.ok(decision.cannotSkipReasons.some((reason) => reason.includes('强制')));
    }
  });
}

test('三张公开示范赌注 ID 唯一', () => {
  assert.equal(DEFAULT_OPEN_BETS.length, 3);
  assert.equal(new Set(DEFAULT_OPEN_BETS.map(({ id }) => id)).size, 3);
});

test('只要有一条冲突未裁决，门禁关闭且 Evals 摘要未就绪', () => {
  assert.equal(DEFAULT_POLICY_CONFLICTS.length, 2);
  assert.equal(canUnlockPlanBuild(DEFAULT_POLICY_CONFLICTS), false);
  assert.equal(getConflictEvalsSummary(DEFAULT_POLICY_CONFLICTS), null);
  for (const conflict of DEFAULT_POLICY_CONFLICTS) {
    const partial = resolvePolicyConflict(DEFAULT_POLICY_CONFLICTS, conflict.id, 'A');
    assert.equal(canUnlockPlanBuild(partial), false);
    assert.equal(getConflictEvalsSummary(partial), null);
    assert.ok(DEFAULT_POLICY_CONFLICTS.every(({ choice }) => choice === null));
  }
});

test('全部裁决即解锁，Evals 随选择实时更新且能验证观察结果', () => {
  const [first, second] = DEFAULT_POLICY_CONFLICTS;
  const partial = resolvePolicyConflict(DEFAULT_POLICY_CONFLICTS, first.id, 'A');
  const complete = resolvePolicyConflict(partial, second.id, 'B');
  assert.equal(canUnlockPlanBuild(complete), true);
  assert.deepEqual(getConflictEvalsSummary(complete), [
    { conflictId: first.id, choice: 'A', assertions: first.options.A.assertions },
    { conflictId: second.id, choice: 'B', assertions: second.options.B.assertions },
  ]);

  const observed = { mainTableWrites: 1, releaseIssuedBy04: false, deliveredScopeMatchesApproved: true };
  for (const { assertions } of getConflictEvalsSummary(complete)) {
    for (const assertion of assertions) {
      assert.ok(assertion.startsWith('assert.'));
      const verify = new Function('assert', 'observed', assertion);
      assert.doesNotThrow(() => verify(assert, observed));
      assert.throws(() => verify(assert, {}), { code: 'ERR_ASSERTION' });
    }
  }

  const updated = resolvePolicyConflict(complete, first.id, 'B');
  assert.equal(canUnlockPlanBuild(updated), true);
  assert.deepEqual(getConflictEvalsSummary(updated)[0].assertions, first.options.B.assertions);
  assert.notDeepEqual(first.options.A.assertions, first.options.B.assertions);
  assert.equal(complete[0].choice, 'A');
});

test('未知冲突 ID 无法解除门禁，无冲突时门禁直接通过', () => {
  const unchanged = resolvePolicyConflict(DEFAULT_POLICY_CONFLICTS, 'missing', 'B');
  assert.equal(unchanged, DEFAULT_POLICY_CONFLICTS);
  assert.equal(canUnlockPlanBuild(unchanged), false);
  assert.equal(canUnlockPlanBuild([]), true);
  assert.deepEqual(getConflictEvalsSummary([]), []);
});
