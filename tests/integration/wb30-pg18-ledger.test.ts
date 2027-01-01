import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { checkedTotal, tokenCount } from '../../packages/plane1-cockpit-runtime/src/wb30/pg/ledger.ts';
import { cmd, digest, id, identity, isolated, isTimeTravelNoPg, success, type Identity } from './wb30-pg18-fixture';
import { coldRead, provision, race, services } from './wb30-pg18-cross-domain.test';

const max = 2147483647;
function reserve(p: Identity, botId: string, currency = 'USD', estimatedCostCents = 70) {
  return {
    ...cmd(p, 'modelrev-1'),
    botId,
    runId: id(),
    requestId: id(),
    currency,
    estimatedCostCents,
    actualExecutionChannel: 'byok' as const,
    actualModelVersion: 'provider-v1',
  };
}
async function limit(pool: Pool, p: Identity) {
  await pool.query(
    `INSERT INTO wb30_owner_limits(tenant_id,billing_owner,currency,limit_cents,updated_at) VALUES($1,$2,'USD',100,now())`,
    [p.actor.tenantId, p.actor.actorId],
  );
}
it('[pure] integer cents and tokens reject fractional, unsafe and overflowing totals', () => {
  expect(checkedTotal([Number.MAX_SAFE_INTEGER - 1, 1])).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => checkedTotal([Number.MAX_SAFE_INTEGER, 1])).toThrow(RangeError);
  expect(tokenCount(max)).toBe(max);
  for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => checkedTotal([value])).toThrow(RangeError);
    expect(() => tokenCount(value)).toThrow(RangeError);
  }
  expect(() => tokenCount(max + 1)).toThrow(RangeError);
  expect(() => tokenCount('1')).toThrow(RangeError);
});

describe.skipIf(isTimeTravelNoPg)('live PG18 usage and budgets', () => {
  it('EVAL-22 empty pool 70 + 70 vs 100, binding replay, separate currencies, release and limit intersection', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        a = await provision(pool, p),
        other = { ...p, projectId: id() };
      other.space = { kind: 'project', projectId: other.projectId };
      await pool.query('UPDATE users SET allowed_project_ids=$2 WHERE id=$1', [
        p.actor.actorId,
        JSON.stringify([p.projectId, other.projectId]),
      ]);
      const b = await provision(pool, other);
      await limit(pool, p);
      // Disjoint project locks leave only owner+currency in common.
      const jobs = [reserve(p, a), reserve(other, b)].map((input) => ({
        action: 'reserveBudget' as const,
        key: id(),
        input,
      }));
      const results = await race(schema, p, ...jobs);
      expect(results.map((r) => r.httpStatus).sort()).toEqual([201, 422]);
      expect(results.find((r) => !r.ok)).toMatchObject({
        error: { code: 'CAPABILITY_UNSUPPORTED', details: { currentUsedCents: 70 } },
      });
      const winner = jobs[results.findIndex((r) => r.ok)]!,
        { botId, runId, requestId } = winner.input;
      expect((await race(schema, p, winner))[0]).toMatchObject({ ok: true, httpStatus: 200, replayed: true });
      expect((await pool.query('SELECT reserved_cents FROM wb30_budget_reservations')).rows).toEqual([
        { reserved_cents: '70' },
      ]);
      const m = async () => (await services(pool, p, id())).models;
      expect(
        await (await m()).reserveBudget(p.actor, { ...winner.input, operationId: id(), estimatedCostCents: 10 }),
      ).toMatchObject({ httpStatus: 409 });
      success(await (await m()).reserveBudget(p.actor, reserve(other, b, 'EUR')));
      const released = success(
        (
          await race(schema, p, {
            action: 'releaseBudget',
            input: { ...cmd(p), space: winner.input.space, botId, runId, requestId, reason: 'Canceled' },
          })
        )[0]!,
      );
      expect(released).toMatchObject({ reservation: { state: 'released' }, ownerBudget: { remainingCents: 100 } });
      expect(await coldRead(schema, p, botId, requestId, runId)).toMatchObject({
        reservation: { settlementRevision: 1, state: 'released' },
        run: { runState: 'failed' },
      });
      await pool.query('UPDATE wb30_bot_models SET budget_cents=60 WHERE bot_id=$1', [a]);
      expect(await (await m()).reserveBudget(p.actor, reserve(p, a))).toMatchObject({
        httpStatus: 422,
        error: { details: { budgetLimitCents: 60 } },
      });
      const request = reserve(other, b);
      const duplicate = await race(
        schema,
        p,
        { action: 'reserveBudget', input: request },
        { action: 'reserveBudget', input: { ...request, runId: id(), operationId: id(), estimatedCostCents: 20 } },
      );
      expect(duplicate.map((r) => r.httpStatus).sort()).toEqual([201, 409]);
      expect(
        (await pool.query('SELECT FROM wb30_budget_reservations WHERE request_id=$1', [request.requestId])).rowCount,
      ).toBe(1);
    }));

  it('EVAL-22 enforces the connection channel and settles a verified receipt exactly once', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        botId = await provision(pool, p),
        input = reserve(p, botId);
      await limit(pool, p);
      const m = async () => (await services(pool, p, id())).models;
      expect(
        await (await m()).reserveBudget(p.actor, { ...input, operationId: id(), actualExecutionChannel: 'n1x_vllm' }),
      ).toMatchObject({ httpStatus: 422 });
      expect((await pool.query('SELECT FROM wb30_budget_reservations')).rowCount).toBe(0);
      success(await (await m()).reserveBudget(p.actor, input));
      const { runId, requestId } = input;
      const charge = {
        ...cmd(p),
        botId,
        requestId,
        runId,
        settlementReceiptId: id(),
        inputTokens: 7,
        outputTokens: 4,
        totalTokens: 11,
        actualCostCents: 37,
        currency: 'USD',
        cachedInputTokens: 0,
      };
      const result = success(await (await m()).settleBudget(p.actor, charge));
      expect(result).toMatchObject({
        reservation: { state: 'settled', settledCents: 37 },
        ledgerEntry: { costCents: 37, costStatus: 'verified' },
        ownerBudget: { reservedCents: 0, remainingCents: 63 },
      });
      expect(success(await (await m()).settleBudget(p.actor, { ...charge, operationId: id() }))).toMatchObject({
        deduplicated: true,
      });
      expect(
        await (
          await m()
        ).settleBudget(p.actor, { ...charge, operationId: id(), settlementReceiptId: id(), actualCostCents: 46 }),
      ).toMatchObject({ httpStatus: 409 });
      expect(await coldRead(schema, p, botId, requestId, runId)).toMatchObject({
        run: { runState: 'completed' },
        reservation: { settlementRevision: 1, settledCents: 37 },
        usage: { costCents: 37, cachedInputTokens: 0, receiptRevision: 1 },
      });
    }));

  it('EVAL-22 unknown costs stay reserved, only one late receipt corrects them, counters and request versions survive a restart', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        botId = await provision(pool, p);
      await limit(pool, p);
      const input = reserve(p, botId),
        { requestId, runId } = input;
      success((await race(schema, p, { action: 'reserveBudget', input }))[0]!);
      const pending = {
        ...cmd(p),
        botId,
        requestId,
        runId,
        settlementReceiptId: id(),
        inputTokens: max,
        outputTokens: 0,
        totalTokens: max,
        actualCostCents: null,
        currency: null,
        cachedInputTokens: max,
      };
      const m = async () => (await services(pool, p, id())).models;
      expect(
        await (await m()).settleBudget(p.actor, { ...pending, operationId: id(), cachedInputTokens: max + 1 }),
      ).toMatchObject({ httpStatus: 400 });
      const settlement = success((await race(schema, p, { action: 'settleBudget', input: pending }))[0]!);
      expect(settlement).toMatchObject({
        reservation: { state: 'reserved', settledCents: null },
        ledgerEntry: { costStatus: 'pending_verification', costCents: null, cachedInputTokens: max },
        ownerBudget: { reservedCents: 70 },
      });
      expect(await (await m()).reserveBudget(p.actor, reserve(p, botId))).toMatchObject({ httpStatus: 422 });
      const late = { ...cmd(p), botId, requestId, runId, receiptId: id(), costCents: 41, currency: 'USD' };
      expect(
        await (await m()).reconcileLateReceipt(p.actor, { ...late, operationId: id(), currency: 'EUR' }),
      ).toMatchObject({ httpStatus: 422 });
      const jobs = [late, { ...late, operationId: id(), receiptId: id(), costCents: 42 }].map((item) => ({
        action: 'reconcileLateReceipt' as const,
        input: item,
        key: id(),
      }));
      const corrected = await race(schema, p, ...jobs);
      expect(corrected.map((r) => r.httpStatus).sort()).toEqual([200, 409]);
      const winner = jobs[corrected.findIndex((r) => r.ok)]!;
      expect((await race(schema, p, winner))[0]).toMatchObject({ ok: true, replayed: true });
      const { costCents, receiptId } = winner.input;
      expect(
        success(await (await m()).reconcileLateReceipt(p.actor, { ...winner.input, operationId: id() })),
      ).toMatchObject({ deduplicated: true, corrected: false });
      expect(await coldRead(schema, p, botId, requestId, runId)).toMatchObject({
        run: { runState: 'completed', configuredModelId: 'model-a' },
        reservation: { state: 'settled', settledCents: costCents, settlementRevision: 2 },
        usage: {
          costCents,
          receiptRevision: 2,
          lastReceiptId: receiptId,
          costStatus: 'verified',
          cachedInputTokens: max,
        },
      });
      const versions = await pool.query(
        `SELECT entity_version FROM wb30_sync_mutations
      WHERE committed AND entity_type='wb30_budget' AND entity_id=$1 ORDER BY entity_version`,
        ['req_' + digest(JSON.stringify([requestId]))],
      );
      expect(versions.rows.map((r) => r.entity_version)).toEqual(['1', '2', '3', '4']);
      expect((await pool.query('SELECT FROM wb30_usage_ledger')).rowCount).toBe(1);
      for (const [table, col] of [
        ['wb30_bot_models', 'budget_cents'],
        ['wb30_budget_reservations', 'budget_limit_cents'],
        ['wb30_budget_reservations', 'reserved_cents'],
        ['wb30_budget_reservations', 'settled_cents'],
        ['wb30_usage_ledger', 'cost_cents'],
      ]) {
        await expect(pool.query(`UPDATE ${table} SET ${col}=$1`, ['9007199254740992'])).rejects.toMatchObject({
          code: '23514',
        });
      }
      for (const [n, code] of [
        [-1, '23514'],
        [max + 1, '22003'],
      ]) {
        await expect(
          pool.query('UPDATE wb30_usage_cache_counts SET cached_input_tokens=$1', [n]),
        ).rejects.toMatchObject({ code });
      }
    }));

  it('EVAL-22 request and reservation identity conflicts never double book or hide as 503', () =>
    isolated(async (pool, schema) => {
      const p = identity(),
        botId = await provision(pool, p),
        billingOwner = p.actor.actorId;
      const record = {
        ...cmd(p),
        botId,
        runId: id(),
        requestId: id(),
        receiptId: id(),
        modelRevisionSnapshot: 'modelrev-1',
        configuredModelId: 'model-a',
        actualExecutionChannel: 'byok' as const,
        actualModelVersion: 'provider-v1',
        connectionId: botId,
        billingOwner,
        inputTokens: 3,
        outputTokens: 2,
        totalTokens: 5,
        cachedInputTokens: 1,
        costCents: 5,
        currency: 'USD',
      };
      const replies = await race(
        schema,
        p,
        { action: 'recordUsageFromRun', input: record },
        {
          action: 'recordUsageFromRun',
          input: { ...record, runId: id(), operationId: id(), receiptId: id(), costCents: 8 },
        },
      );
      expect(replies.map((r) => r.httpStatus).sort()).toEqual([201, 409]);
      expect((await pool.query('SELECT FROM wb30_usage_ledger')).rowCount).toBe(1);
      const original = reserve(p, botId),
        collision = reserve(p, botId);
      success(await (await services(pool, p, id())).models.reserveBudget(p.actor, original));
      const occupied =
        'resv_' + digest([p.actor.tenantId, collision.requestId, collision.runId, billingOwner].join(':')).slice(0, 24);
      await pool.query('UPDATE wb30_budget_reservations SET reservation_id=$1 WHERE request_id=$2', [
        occupied,
        original.requestId,
      ]);
      expect(await (await services(pool, p, id())).models.reserveBudget(p.actor, collision)).toMatchObject({
        httpStatus: 409,
        error: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' },
      });
      expect((await pool.query('SELECT FROM wb30_budget_reservations')).rowCount).toBe(1);
    }));
});
