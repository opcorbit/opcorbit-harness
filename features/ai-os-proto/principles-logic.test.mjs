import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCardVerdict,
  DEFAULT_SEVEN_PRINCIPLES,
  evaluateSevenPrinciplesGate,
} from './principles-logic.ts';

function rowsWithChange(id, change) {
  return DEFAULT_SEVEN_PRINCIPLES.map((row) => (row.id === id ? { ...row, ...change } : row));
}

test('defines all seven named principles with separate checks and evidence descriptions', () => {
  assert.deepEqual(
    DEFAULT_SEVEN_PRINCIPLES.map(({ id, name }) => [id, name]),
    [
      [1, 'Poteto Pyramid'],
      [2, 'Code is Memory'],
      [3, 'Shift Left'],
      [4, 'Verification-first'],
      [5, 'Inner / Outer Loop'],
      [6, 'Skill-based Orchestration'],
      [7, 'Three Elemental Skills'],
    ],
  );
  for (const row of DEFAULT_SEVEN_PRINCIPLES) {
    assert.equal(row.innerLoopStatus, 'pass');
    assert.equal(row.outerLoopStatus, 'pass');
    assert.equal(row.envType, 'real_runtime');
    assert.ok(row.redToGreenSummary.trim());
    assert.ok(row.missingEvidenceReason.trim());
  }
});

for (const [status, label] of [
  ['pending', '待验证'],
  ['skipped', '已跳过'],
  ['fail', '未通过'],
]) {
  test(`blocks seven inner passes when one independent outer check is ${status}`, () => {
    const gate = evaluateSevenPrinciplesGate(rowsWithChange(5, { outerLoopStatus: status }));

    assert.equal(gate.eligibleForSwitch, false);
    assert.equal(gate.innerPassCount, 7);
    assert.equal(gate.outerPassCount, 6);
    assert.equal(gate.mockOnlyCount, 0);
    assert.equal(gate.componentOnly, false);
    assert.equal(gate.blockers.length, 1);
    assert.match(gate.blockers[0], new RegExp(`5.*独立外循环.*${label}`));
  });
}

test('requires the implementation self-check as well as the independent check', () => {
  const gate = evaluateSevenPrinciplesGate(rowsWithChange(2, { innerLoopStatus: 'pending' }));

  assert.equal(gate.eligibleForSwitch, false);
  assert.equal(gate.innerPassCount, 6);
  assert.equal(gate.outerPassCount, 7);
  assert.match(gate.blockers[0], /2.*内循环.*待验证/);
});

test('marks double-green with one synthetic replacement as component-only and blocks switching', () => {
  const gate = evaluateSevenPrinciplesGate(rowsWithChange(7, { envType: 'synthetic_mock' }));

  assert.equal(gate.eligibleForSwitch, false);
  assert.equal(gate.innerPassCount, 7);
  assert.equal(gate.outerPassCount, 7);
  assert.equal(gate.mockOnlyCount, 1);
  assert.equal(gate.componentOnly, true);
  assert.equal(gate.blockers.length, 1);
  assert.match(gate.blockers[0], /7.*仅组件\/合成通过，不可宣称真实环境已验收/);
});

test('reports multiple synthetic gaps and an independent check failure together', () => {
  const rows = rowsWithChange(5, { outerLoopStatus: 'fail', envType: 'synthetic_mock' });
  const gate = evaluateSevenPrinciplesGate(
    rows.map((row) => (row.id === 7 ? { ...row, envType: 'synthetic_mock' } : row)),
  );

  assert.equal(gate.eligibleForSwitch, false);
  assert.equal(gate.innerPassCount, 7);
  assert.equal(gate.outerPassCount, 6);
  assert.equal(gate.mockOnlyCount, 2);
  assert.equal(gate.componentOnly, false);
  assert.equal(gate.blockers.length, 3);
  assert.match(gate.blockers[0], /5.*独立外循环.*未通过/);
  assert.match(gate.blockers[1], /5.*不可宣称真实环境已验收/);
  assert.match(gate.blockers[2], /7.*不可宣称真实环境已验收/);
});

test('allows switching when all seven distinct real-runtime rows are double-green', () => {
  const rows = [...DEFAULT_SEVEN_PRINCIPLES].reverse().map((row) => Object.freeze({ ...row }));

  assert.deepEqual(evaluateSevenPrinciplesGate(Object.freeze(rows)), {
    eligibleForSwitch: true,
    innerPassCount: 7,
    outerPassCount: 7,
    mockOnlyCount: 0,
    componentOnly: false,
    blockers: [],
  });
});

test('blocks when one of the seven principles is missing', () => {
  const gate = evaluateSevenPrinciplesGate(DEFAULT_SEVEN_PRINCIPLES.filter((row) => row.id !== 3));

  assert.equal(gate.eligibleForSwitch, false);
  assert.equal(gate.innerPassCount, 6);
  assert.equal(gate.outerPassCount, 6);
  assert.match(gate.blockers[0], /3.*缺少证据记录/);
});

test('blocks a duplicate ID even when seven rows were supplied', () => {
  const rows = DEFAULT_SEVEN_PRINCIPLES.filter((row) => row.id !== 7);
  const gate = evaluateSevenPrinciplesGate([...rows, ...rows.filter((row) => row.id === 1)]);

  assert.equal(gate.eligibleForSwitch, false);
  assert.equal(gate.innerPassCount, 5);
  assert.equal(gate.outerPassCount, 5);
  assert.match(gate.blockers[0], /1.*重复证据记录/);
  assert.match(gate.blockers[1], /7.*缺少证据记录/);
});

test('blocks an extra out-of-range ID even if all seven expected rows pass', () => {
  const gate = evaluateSevenPrinciplesGate([
    ...DEFAULT_SEVEN_PRINCIPLES,
    { ...DEFAULT_SEVEN_PRINCIPLES[0], id: 8 },
  ]);

  assert.equal(gate.eligibleForSwitch, false);
  assert.equal(gate.innerPassCount, 7);
  assert.equal(gate.outerPassCount, 7);
  assert.match(gate.blockers[0], /8.*不在七项原则中/);
});

test('supports switching among approval, rejection, revision, and undecided', () => {
  const undecided = Object.freeze({ verdict: 'undecided', note: '' });
  const approved = applyCardVerdict(undecided, 'approve');
  const rejected = applyCardVerdict(approved, 'reject');
  const revised = applyCardVerdict(rejected, 'revise', '  先补完整复验步骤  ');

  assert.deepEqual(approved, { verdict: 'approve', note: '' });
  assert.deepEqual(rejected, { verdict: 'reject', note: '' });
  assert.deepEqual(revised, { verdict: 'revise', note: '先补完整复验步骤' });
  assert.deepEqual(applyCardVerdict(revised, 'undecided'), undecided);
  assert.deepEqual(undecided, { verdict: 'undecided', note: '' });
});

test('waits for a nonblank revision note and leaves the prior review untouched', () => {
  const approved = Object.freeze({ verdict: 'approve', note: '' });

  assert.equal(applyCardVerdict(approved, 'revise'), approved);
  assert.equal(applyCardVerdict(approved, 'revise', '  \t  '), approved);
});

test('discards an old revision note when the verdict is changed', () => {
  const revised = Object.freeze({ verdict: 'revise', note: '补复验记录' });

  assert.equal(applyCardVerdict(revised, 'revise', ' 补复验记录 '), revised);
  assert.deepEqual(applyCardVerdict(revised, 'approve', revised.note), {
    verdict: 'approve',
    note: '',
  });
  assert.equal(revised.note, '补复验记录');
});
