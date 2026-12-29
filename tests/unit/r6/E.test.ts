import { describe, expect, it } from 'vitest';

import {
  ScopedCacheStore,
  type CacheScope,
} from '../../../src/client-runtime/scoped-cache';

describe('ScopedCacheStore', () => {
  it('reads and overwrites the exact entry across colliding opportunities', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: 'tenant', opportunityId: 'opp1' };
    const second = { tenantId: 'tenant', opportunityId: 'opp1::sub' };

    expect(cache.get(second, 'draft')).toBeUndefined();
    cache.set(first, 'sub::draft', 'first opportunity');
    cache.set(second, 'draft', 'second opportunity');
    cache.set(first, 'sub::draft', 'updated first opportunity');

    expect(cache.get(first, 'sub::draft')).toBe('updated first opportunity');
    expect(cache.get(second, 'draft')).toBe('second opportunity');
    expect(cache.size).toBe(2);
  });

  it('clears an exact opportunity and counts its entries without removing longer prefixes', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: 'tenant', opportunityId: 'opp1' };
    const second = { tenantId: 'tenant', opportunityId: 'opp1::sub' };

    cache.set(first, 'sub::draft', 'clear me');
    cache.set(second, 'review', 'keep me');
    cache.set(first, 'attachments', undefined);

    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(2);
    expect(cache.get(first, 'sub::draft')).toBeUndefined();
    expect(cache.get(second, 'review')).toBe('keep me');
    expect(cache.size).toBe(1);
    expect(cache.generation).toBe(0);
    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(0);
  });

  it('preserves tenant boundaries when tenant and opportunity delimiters can shift', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: '租户', opportunityId: ' 区::机会 ' };
    const second = { tenantId: '租户:: 区', opportunityId: '机会 ' };

    cache.set(first, '草稿', 'first tenant');
    cache.set(second, '草稿', 'second tenant');

    expect(cache.get(first, '草稿')).toBe('first tenant');
    expect(cache.get(second, '草稿')).toBe('second tenant');
    expect(cache.invalidateOpportunity(second.tenantId, second.opportunityId)).toBe(1);
    expect(cache.get(first, '草稿')).toBe('first tenant');
    expect(cache.get(second, '草稿')).toBeUndefined();
  });

  it('does not match an empty invalidation scope against delimiter-prefixed IDs', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: '::local', opportunityId: 'active' };
    const second = { tenantId: 'tenant', opportunityId: '::active' };

    cache.set(first, 'draft', 'local draft');
    cache.set(second, 'draft', 'active draft');

    expect(cache.invalidateOpportunity('', 'local')).toBe(0);
    expect(cache.invalidateOpportunity('tenant', '')).toBe(0);
    expect(cache.get(first, 'draft')).toBe('local draft');
    expect(cache.get(second, 'draft')).toBe('active draft');
    expect(cache.size).toBe(2);
  });

  it('rejects empty get and set components without mutating valid state', () => {
    const cache = new ScopedCacheStore();
    const scope = { tenantId: 'tenant', opportunityId: 'opp1' };
    const invalidAddresses: [CacheScope, string][] = [
      [{ ...scope, tenantId: '' }, 'draft'],
      [{ ...scope, opportunityId: '' }, 'draft'],
      [scope, ''],
    ];

    cache.set(scope, 'draft', 'retained');
    for (const [invalidScope, key] of invalidAddresses) {
      expect(() => cache.get(invalidScope, key)).toThrow(/requires non-empty/);
      expect(() => cache.set(invalidScope, key, 'rejected')).toThrow(/requires non-empty/);
    }
    expect(cache.invalidateOpportunity('', scope.opportunityId)).toBe(0);
    expect(cache.invalidateOpportunity(scope.tenantId, '')).toBe(0);
    expect(cache.get(scope, 'draft')).toBe('retained');
    expect(cache.size).toBe(1);
    expect(cache.generation).toBe(0);
  });

  it('keeps conventional scopes isolated and clears them before revocation notification', () => {
    const cache = new ScopedCacheStore();
    const first = { tenantId: 'tenant', opportunityId: 'opp1' };
    const second = { tenantId: 'tenant', opportunityId: 'opp10' };
    const third = { tenantId: 'tenant2', opportunityId: 'opp1' };
    const notifications: number[] = [];
    const unsubscribe = cache.subscribeRevocation(() => {
      expect(cache.size).toBe(0);
      for (const scope of [first, second, third]) {
        expect(cache.get(scope, 'draft')).toBeUndefined();
      }
      notifications.push(cache.generation);
    });

    expect(cache.generation).toBe(0);
    cache.set(first, 'draft', 'draft 1');
    cache.set(second, 'draft', 'draft 2');
    cache.set(third, 'draft', 'draft 3');
    cache.set(first, 'draft', undefined);
    expect(cache.size).toBe(3);
    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(1);
    expect(cache.get(second, 'draft')).toBe('draft 2');
    expect(cache.get(third, 'draft')).toBe('draft 3');
    expect(cache.invalidateOpportunity(first.tenantId, first.opportunityId)).toBe(0);
    expect(cache.generation).toBe(0);
    expect(notifications).toEqual([]);

    cache.clearAllOnRevocation();
    cache.clearAllOnRevocation();
    expect(notifications).toEqual([1, 2]);
    unsubscribe();
    cache.set(first, 'draft', 'new session');
    expect(cache.get(first, 'draft')).toBe('new session');
    cache.clearAllOnRevocation();
    expect(cache.size).toBe(0);
    expect(cache.generation).toBe(3);
    expect(notifications).toEqual([1, 2]);
  });
});

type Address = CacheScope & { key: string };
type Slot = 0 | 1 | 2 | 3;
type Layout = readonly [Address, Address, Address, Address];
type Value = number | boolean | string | { revision: string } | undefined;

type Operation =
  | { kind: 'read' | 'invalidate'; slot: Slot }
  | { kind: 'write'; slot: Slot; value: Value }
  | { kind: 'revoke' };

function address(tenantId: string, opportunityId: string, key: string): Address {
  return { tenantId, opportunityId, key };
}

// In every layout, slots 0 and 2 are different entries in one scope.
// Slots 1 and 3 each represent another scope.
const layouts: readonly Layout[] = [
  [
    address('tenant', 'opp1', 'sub::draft'),
    address('tenant', 'opp1::sub', 'draft'),
    address('tenant', 'opp1', 'sub::draft::attachment'),
    address('tenant2', 'opp1', 'sub::draft'),
  ],
  [
    address('tenant', 'east::opp', 'draft'),
    address('tenant::east', 'opp', 'draft'),
    address('tenant', 'east::opp', 'draft::review'),
    address('tenant::east::opp', 'review', 'draft'),
  ],
  [
    address('a', 'b', 'c::d::e'),
    address('a', 'b::c', 'd::e'),
    address('a', 'b', 'e'),
    address('a::b', 'c::d', 'e'),
  ],
  [
    address(' ', ' ', ' '),
    address(' ', ' ::sub', ' '),
    address(' ', ' ', '\t'),
    address('  ', ' ', ' '),
  ],
  [
    address('客户🐙', '机会é', '草稿::🧪'),
    address('客户🐙', '机会e\u0301', '草稿::🧪'),
    address('客户🐙', '机会é', '草稿::🧪\u200d'),
    address('客户🐙\u200d', '机会é', '草稿::🧪'),
  ],
  [
    address('::', '::', '::draft'),
    address('::', '::::', 'draft'),
    address('::', '::', 'draft'),
    address('::::', '::', 'draft'),
  ],
  [
    address('a","b', 'c\\d', 'draft\u0000'),
    address('a', 'b","c\\d', 'draft\u0000'),
    address('a","b', 'c\\d', 'draft'),
    address('a","b', 'c\\d\u0000', 'draft'),
  ],
  [
    address('tenant', 'line\n\ud800', 'key\t'),
    address('tenant', 'line\n\ufffd', 'key\t'),
    address('tenant', 'line\n\ud800', 'key'),
    address('tenant\n', 'line\n\ud800', 'key\t'),
  ],
];

const writeOrders = [
  [0, 1, 2, 3],
  [1, 2, 3, 0],
  [2, 3, 0, 1],
  [3, 0, 1, 2],
] as const;
const clearOrders = [
  [0, 1],
  [1, 0],
  [3, 0],
  [0, 3],
] as const;
const initialValues = ['first draft', false, undefined, 0] as const;

function scenario(
  writeOrder: (typeof writeOrders)[number],
  overwrite: Slot,
  [firstClear, secondClear]: (typeof clearOrders)[number],
  repopulateCleared: boolean,
): Operation[] {
  const repairSlot = repopulateCleared ? firstClear : secondClear;
  const nextSessionSlot = repopulateCleared ? secondClear : firstClear;
  const ops: Operation[] = [{ kind: 'read', slot: writeOrder[3] }];
  const [first, second, third, fourth] = writeOrder;
  for (const [slot, peer] of [
    [first, third], [second, fourth], [third, first], [fourth, second],
  ] as const) {
    ops.push({ kind: 'write', slot, value: initialValues[slot] }, { kind: 'read', slot: peer });
  }
  return [
    ...ops,
    { kind: 'write', slot: overwrite, value: { revision: 'updated draft' } },
    { kind: 'invalidate', slot: firstClear },
    { kind: 'read', slot: secondClear },
    { kind: 'invalidate', slot: firstClear },
    { kind: 'write', slot: repairSlot, value: 'pending review' },
    { kind: 'revoke' },
    { kind: 'read', slot: repairSlot },
    { kind: 'write', slot: nextSessionSlot, value: 'new session' },
    { kind: 'write', slot: 2, value: 'new attachment' },
    { kind: 'invalidate', slot: secondClear },
    { kind: 'read', slot: nextSessionSlot },
    { kind: 'revoke' },
    { kind: 'revoke' },
  ];
}

class ReferenceCache {
  private readonly tenants = new Map<string, Map<string, Map<string, Value>>>();

  read({ tenantId, opportunityId, key }: Address): Value {
    return this.tenants.get(tenantId)?.get(opportunityId)?.get(key);
  }

  write({ tenantId, opportunityId, key }: Address, value: Value): void {
    let opportunities = this.tenants.get(tenantId);
    if (!opportunities) {
      opportunities = new Map();
      this.tenants.set(tenantId, opportunities);
    }
    let entries = opportunities.get(opportunityId);
    if (!entries) {
      entries = new Map();
      opportunities.set(opportunityId, entries);
    }
    entries.set(key, value);
  }

  invalidate({ tenantId, opportunityId }: Address): number {
    const opportunities = this.tenants.get(tenantId);
    const removed = opportunities?.get(opportunityId)?.size ?? 0;
    opportunities?.delete(opportunityId);
    return removed;
  }

  revoke(): void {
    this.tenants.clear();
  }

  get size(): number {
    let size = 0;
    for (const opportunities of this.tenants.values()) {
      for (const entries of opportunities.values()) size += entries.size;
    }
    return size;
  }
}

function checkScenario(layout: Layout, operations: Operation[], label: string): void {
  const cache = new ScopedCacheStore();
  const reference = new ReferenceCache();
  let generation = 0;

  for (const [index, op] of operations.entries()) {
    const step = `${label}, step ${index + 1}: ${op.kind}`;
    if (op.kind === 'revoke') {
      cache.clearAllOnRevocation();
      reference.revoke();
      generation += 1;
    } else {
      const target = layout[op.slot];
      switch (op.kind) {
        case 'read':
          expect(cache.get(target, target.key), step).toBe(reference.read(target));
          break;
        case 'write':
          cache.set(target, target.key, op.value);
          reference.write(target, op.value);
          break;
        case 'invalidate':
          expect(cache.invalidateOpportunity(target.tenantId, target.opportunityId), step)
            .toBe(reference.invalidate(target));
          break;
      }
    }

    for (const [slot, probe] of layout.entries()) {
      expect(cache.get(probe, probe.key), `${step}, slot ${slot}`).toBe(reference.read(probe));
    }
    expect(cache.size, `${step}, size`).toBe(reference.size);
    expect(cache.generation, `${step}, generation`).toBe(generation);
  }
}

it('matches an independent nested Map after every cross-scope state transition', () => {
  const seen = new Set<string>();
  const operationProfiles = new Set<string>();
  for (const [index, layout] of layouts.entries()) {
    for (const order of writeOrders) {
      for (const overwrite of order) {
        for (const clearOrder of clearOrders) {
          for (const repopulateCleared of [false, true]) {
            const operations = scenario(order, overwrite, clearOrder, repopulateCleared);
            const profile = JSON.stringify(operations);
            const signature = JSON.stringify([layout, operations]);
            expect(seen.has(signature), 'duplicate address layout and sequence').toBe(false);
            seen.add(signature);
            operationProfiles.add(profile);
            checkScenario(layout, operations, `layout ${index + 1}, case ${seen.size}`);
          }
        }
      }
    }
  }
  expect(operationProfiles.size).toBe(128);
  expect(seen.size).toBe(1_024);
  console.log(`R6E_CASES=${seen.size}`);
});
