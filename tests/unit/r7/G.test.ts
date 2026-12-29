import { createHash, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { Actor } from '@contracts/identity';
import {
  executeWithIsolatedSelection,
  isolateAndProveSelection,
  isolateSelectionBundle,
  SelectionIsolationStore,
  type OutboundDispatchPayload,
  type SelectionSourceInput,
  type StoredSelectionGuardBundle,
} from '@/artifacts/selection-isolation-g2';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

const actor: Actor = {
  actorId: 'actor_r7g',
  tenantId: 'tenant_r7g',
  displayName: 'Synthetic R7G operator',
  role: 'operator',
  allowedProjectIds: ['project_r7g'],
  active: true,
};
const projectId = 'project_r7g';
const verifiedAt = '2026-12-29T00:00:00.000Z';
const updatedAt = '2026-12-29T00:01:00.000Z';
const blockedCode = 'SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND';
const duplicateSources: SelectionSourceInput[] = [
  {
    kind: 'text',
    itemId: 'shared',
    sourceId: 'note',
    fullText: 'selected only',
    selection: { mode: 'char_range', startChar: 0, endChar: 8 },
  },
  {
    kind: 'structured_json',
    itemId: 'shared',
    sourceId: 'record',
    document: { title: 'different material' },
    selectedFieldPaths: ['title'],
  },
  {
    kind: 'text',
    itemId: 'other',
    sourceId: 'appendix',
    fullText: 'other',
    selection: { mode: 'char_range', startChar: 0, endChar: 5 },
  },
];

function evaluate(store: SelectionIsolationStore, sources: SelectionSourceInput[]) {
  return store.evaluateAndRecordBundle({ actor, projectId, policyEpoch: 1, sources, verifiedAt });
}

function remove(
  store: SelectionIsolationStore,
  bundle: StoredSelectionGuardBundle,
  itemId: string,
  ifMatchVersion = bundle.version,
) {
  return store.removeItemFromBundle({ actor, bundleId: bundle.bundleId, itemId, ifMatchVersion, updatedAt });
}

function hash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

type ExpectedItem = { itemId: string; sourceId: string; emitted: string };

function expectedDigest(items: readonly ExpectedItem[]): string {
  const [only] = items;
  if (items.length === 1 && only !== undefined) return hash(only.emitted);
  return hash(items.map(({ itemId, emitted }) => `${itemId}\0${hash(emitted)}\n`).join(''));
}

function expectStored(bundle: StoredSelectionGuardBundle, items: readonly ExpectedItem[], version: number) {
  const bytes = items.reduce((sum, item) => sum + Buffer.byteLength(item.emitted), 0);
  const blocked = items.length === 0;
  expect(bundle.version).toBe(version);
  expect(bundle.outboundBlocked).toBe(blocked);
  expect(bundle.outboundRequestsSent).toBe(0);
  expect(bundle.failureCode).toBe(blocked ? blockedCode : null);
  expect(bundle.proof).toMatchObject({
    selectionSha256: expectedDigest(items),
    proofStatus: blocked ? 'unprovable_zero_outbound' : 'proven_isolated',
    selectedBytes: bytes,
    outboundBlocked: blocked,
    outboundPayloadBytes: bytes,
  });
  expect(bundle.metrics).toMatchObject({
    selectedBytes: bytes,
    outboundPayloadBytes: bytes,
    outOfSelectionBytes: 0,
    hiddenFieldBytes: 0,
    imageMetadataBytes: 0,
  });
  expect(bundle.items.map((item) => ({
    itemId: item.itemId,
    sourceId: item.sourceId,
    emitted: item.emittedTextUtf8,
    digest: item.selectionSha256,
    anchorId: item.anchor.itemId,
  }))).toEqual(items.map((item) => ({
    ...item,
    digest: hash(item.emitted),
    anchorId: item.itemId,
  })));
}

function expectDispatched(payload: OutboundDispatchPayload, items: readonly ExpectedItem[]) {
  expect(payload.bundleSha256).toBe(expectedDigest(items));
  expect(payload.totalOutboundBytes).toBe(items.reduce((sum, item) => sum + Buffer.byteLength(item.emitted), 0));
  expect(payload.items.map((item) => ({
    itemId: item.itemId,
    sourceId: item.sourceId,
    emitted: Buffer.from(item.payloadBytes).toString('utf8'),
  }))).toEqual(items);
}

it('control: sends distinct items from one source, removes one at a time, then clears', async () => {
  const sources: SelectionSourceInput[] = [
    {
      kind: 'text', sourceId: 'same-note', itemId: 'constructor',
      fullText: '片段🧪\nother', selection: { mode: 'char_range', startChar: 0, endChar: 3 },
    },
    {
      kind: 'text', sourceId: 'same-note', itemId: 'Constructor',
      fullText: '片段🧪\nother', selection: { mode: 'line_range', startLine: 2, endLine: 2 },
    },
  ];
  const expected = [
    { itemId: 'constructor', sourceId: 'same-note', emitted: '片段🧪' },
    { itemId: 'Constructor', sourceId: 'same-note', emitted: 'other' },
  ];
  const dispatch = vi.fn((payload: OutboundDispatchPayload) => {
    expectDispatched(payload, expected);
    return 'synthetic receipt';
  });
  const sent = await executeWithIsolatedSelection({ tenantId: actor.tenantId, sources, verifiedAt }, dispatch);
  expect(sent).toMatchObject({ ok: true, outboundRequestsSent: 1, outboundResponse: 'synthetic receipt' });
  expect(dispatch).toHaveBeenCalledTimes(1);

  const store = new SelectionIsolationStore();
  const created = evaluate(store, sources);
  if (!created.ok) throw new Error(`control creation failed: ${created.reason}`);
  expectStored(created.bundle, expected, 1);
  expect(remove(store, created.bundle, 'constructor', 0)).toMatchObject({
    ok: false, status: 412, code: 'PRECONDITION_VERSION_MISMATCH',
  });
  expect(remove(store, created.bundle, 'missing')).toMatchObject({
    ok: false, status: 422, code: 'ITEM_NOT_FOUND',
  });
  expect(store.listAuthorizedBundles(actor)).toEqual([created.bundle]);

  const first = remove(store, created.bundle, 'constructor');
  if (!first.ok) throw new Error(`first control removal failed: ${first.message}`);
  expectStored(first.bundle, [{ itemId: 'Constructor', sourceId: 'same-note', emitted: 'other' }], 2);
  expect(first.bundle.updatedAt).toBe(updatedAt);
  const last = remove(store, first.bundle, 'Constructor');
  if (!last.ok) throw new Error(`last control removal failed: ${last.message}`);
  expectStored(last.bundle, [], 3);
  expect(store.listAuthorizedBundles(actor)).toEqual([last.bundle]);
  expect(remove(store, last.bundle, 'Constructor')).toMatchObject({
    ok: false, status: 422, code: 'ITEM_NOT_FOUND',
  });
});

it('control: an omitted item ID yields an individually removable item', () => {
  const store = new SelectionIsolationStore();
  const created = evaluate(store, [{
    kind: 'text', sourceId: 'no-id', fullText: 'generated identity',
    selection: { mode: 'char_range', startChar: 0, endChar: 9 },
  }]);
  if (!created.ok) throw new Error(`implicit identity creation failed: ${created.reason}`);
  const [item] = created.bundle.items;
  if (item === undefined) throw new Error('missing implicit identity');
  expect(item.itemId).toMatch(/^selitem_[0-9a-f]{10}$/);
  expectStored(created.bundle, [{ itemId: item.itemId, sourceId: 'no-id', emitted: 'generated' }], 1);
  const removed = remove(store, created.bundle, item.itemId);
  if (!removed.ok) throw new Error(`implicit identity removal failed: ${removed.message}`);
  expectStored(removed.bundle, [], 2);
});

it('rejects different sources sharing one ID before dispatch, with zero bytes and calls', async () => {
  const dispatch = vi.fn(() => 'synthetic receipt');
  const result = await executeWithIsolatedSelection(
    { tenantId: actor.tenantId, sources: duplicateSources, verifiedAt },
    dispatch,
  );
  expect.soft(result).toMatchObject({
    ok: false, code: blockedCode, outboundRequestsSent: 0, outboundResponse: null,
    proof: {
      proofStatus: 'unprovable_zero_outbound',
      outboundBlocked: true,
      selectedBytes: 0,
      outboundPayloadBytes: 0,
    },
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it('rejects a generated ID that collides with a later explicit ID', async () => {
  vi.mocked(randomUUID).mockReturnValueOnce('01234567-89ab-4cde-8123-456789abcdef');
  const sources: SelectionSourceInput[] = [
    {
      kind: 'text', sourceId: 'implicit', fullText: 'selected',
      selection: { mode: 'char_range', startChar: 0, endChar: 8 },
    },
    {
      kind: 'structured_json', sourceId: 'explicit', itemId: 'selitem_0123456789',
      document: { title: 'different material' }, selectedFieldPaths: ['title'],
    },
  ];
  const dispatch = vi.fn(() => 'synthetic receipt');
  const result = await executeWithIsolatedSelection({ tenantId: actor.tenantId, sources, verifiedAt }, dispatch);
  expect.soft(result).toMatchObject({
    ok: false, code: blockedCode, outboundRequestsSent: 0,
    proof: { outboundBlocked: true, outboundPayloadBytes: 0 },
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it('records a duplicate batch only as blocked and cannot delete multiple items by one ID', () => {
  const store = new SelectionIsolationStore();
  const created = evaluate(store, duplicateSources);
  expect.soft(created).toMatchObject({ ok: false, status: 422, code: blockedCode });
  const bundle = created.bundle;
  if (bundle === undefined) throw new Error('expected a blocked audit record');
  expect.soft(bundle.items.map((item) => item.itemId)).toEqual([]);
  expect.soft(bundle.proof.outboundPayloadBytes).toBe(0);

  const removed = remove(store, bundle, 'shared');
  expect.soft(removed).toMatchObject({ ok: false, status: 422, code: 'ITEM_NOT_FOUND' });
  expect(store.listAuthorizedBundles(actor)).toEqual([bundle]);
  expectStored(bundle, [], 1);
});

it('refuses to mutate an older ambiguous bundle even when a distinct item is requested', () => {
  const store = new SelectionIsolationStore();
  const sources = duplicateSources.map((source, index) => ({ ...source, itemId: `initial-${index}` }));
  const created = evaluate(store, sources);
  if (!created.ok) throw new Error(`legacy fixture creation failed: ${created.reason}`);

  // Seed only the legacy state that the current public creation API must reject.
  const legacyRaw = duplicateSources.map((source) => {
    const result = isolateAndProveSelection({ tenantId: actor.tenantId, source, verifiedAt });
    if (!result.ok) throw new Error(`legacy fixture item failed: ${result.reason}`);
    return result.item;
  });
  store['rawItemsByBundle'].set(created.bundle.bundleId, legacyRaw);
  const legacyBundle = {
    ...created.bundle,
    items: legacyRaw.map(({ emittedBytes, ...item }) => item),
  };
  const before = structuredClone(legacyBundle);
  store.bundles.set(legacyBundle.bundleId, legacyBundle);

  expect(remove(store, before, 'shared', 0)).toMatchObject({
    ok: false, status: 412, code: 'PRECONDITION_VERSION_MISMATCH',
  });
  for (const itemId of ['other', 'shared']) {
    expect.soft(remove(store, before, itemId)).toMatchObject({
      ok: false, status: 422, code: blockedCode,
    });
    expect.soft(store.listAuthorizedBundles(actor)).toEqual([before]);
  }
});

type SelectionProfile =
  | {
      input: Omit<Extract<SelectionSourceInput, { kind: 'text' }>, 'itemId' | 'sourceId'>;
      emitted: string | null;
    }
  | {
      input: Omit<Extract<SelectionSourceInput, { kind: 'structured_json' }>, 'itemId' | 'sourceId'>;
      emitted: string;
    }
  | {
      input: Omit<Extract<SelectionSourceInput, { kind: 'binary' }>, 'itemId' | 'sourceId'>;
      emitted: null;
    };

const profiles: SelectionProfile[] = [
  {
    input: {
      kind: 'text', fullText: 'xxalphaZZ',
      selection: { mode: 'char_range', startChar: 2, endChar: 7 },
      forbiddenCanaryTokens: ['ZZ'],
    },
    emitted: 'alpha',
  },
  {
    input: {
      kind: 'text', fullText: '前🧪é尾',
      selection: { mode: 'byte_range', startByte: 3, endByte: 9 },
    },
    emitted: '🧪é',
  },
  {
    input: {
      kind: 'text', fullText: 'before\r\nline 2\r\n行 3\r\nafter',
      selection: { mode: 'line_range', startLine: 2, endLine: 3 },
    },
    emitted: 'line 2\n行 3',
  },
  {
    input: {
      kind: 'structured_json',
      document: { rows: [{ label: '公开' }], title: 'brief', _private: 'HIDDEN' },
      selectedFieldPaths: ['title', 'rows.0.label'],
    },
    emitted: '{"rows.0.label":"公开","title":"brief"}',
  },
  {
    input: {
      kind: 'text', fullText: 'beforeBLOCKafter',
      selection: { mode: 'char_range', startChar: 6, endChar: 11 },
      forbiddenCanaryTokens: ['BLOCK'],
    },
    emitted: null,
  },
  {
    input: { kind: 'binary', mimeType: 'application/octet-stream', rawBytes: 'AAEC' },
    emitted: null,
  },
];

const layouts = [
  { ids: ['a', 'b'], ambiguous: false },
  { ids: ['a', 'a'], ambiguous: true },
  { ids: ['a', 'b', 'c'], ambiguous: false },
  { ids: ['a', 'b', 'a'], ambiguous: true },
  { ids: ['a', 'a', 'b'], ambiguous: true },
  { ids: ['a', 'b', 'b'], ambiguous: true },
  { ids: ['a', 'a', 'a'], ambiguous: true },
  { ids: ['a', 'b', 'c', 'd'], ambiguous: false },
];

const anchors: readonly SelectionProfile[] = [
  {
    input: {
      kind: 'text', fullText: 'anchor:gamma',
      selection: { mode: 'char_range', startChar: 7, endChar: 12 },
    },
    emitted: 'gamma',
  },
  {
    input: {
      kind: 'structured_json', document: { visible: 'delta', internal: 'HIDDEN' },
      selectedFieldPaths: ['visible'],
    },
    emitted: '{"visible":"delta"}',
  },
];

const actions = [
  { fromEnd: false, probe: null },
  { fromEnd: true, probe: null },
  { fromEnd: false, probe: 'stale' },
  { fromEnd: true, probe: 'missing' },
] as const;

it('matches the independent oracle in every deterministic business combination', async () => {
  const signatures = new Set<string>();
  let checked = 0;

  for (const first of profiles) {
    for (const second of profiles) {
      for (const layout of layouts) {
        for (const action of actions) {
          const selected = [first, second, ...anchors].slice(0, layout.ids.length);
          const sources = selected.map((profile, index): SelectionSourceInput => {
            const itemId = layout.ids[index];
            if (itemId === undefined) throw new Error('missing fixture identity');
            return { ...profile.input, sourceId: `source-${index}`, itemId };
          });
          const targetIndex = action.fromEnd ? sources.length - 1 : 0;
          const target = sources[targetIndex];
          if (target?.itemId === undefined) throw new Error('missing removal target');

          // Normalize identities to first occurrence positions so renaming IDs adds zero cases.
          const signature = JSON.stringify({
            inputs: selected.map(({ input }) => input),
            identityPartition: layout.ids.map((id) => layout.ids.indexOf(id)),
            targetIndex,
            probe: action.probe,
          });
          expect(signatures.has(signature), signature).toBe(false);
          signatures.add(signature);

          const expected = selected.flatMap(({ emitted }, index): ExpectedItem[] => {
            const source = sources[index];
            if (source?.itemId === undefined) throw new Error('missing oracle identity');
            return emitted === null ? [] : [{ itemId: source.itemId, sourceId: source.sourceId, emitted }];
          });
          const shouldBlock = layout.ambiguous || expected.length !== selected.length;
          const params = { tenantId: actor.tenantId, sources, verifiedAt };
          const isolated = isolateSelectionBundle(params);
          const dispatch = vi.fn((_payload: OutboundDispatchPayload) => 'synthetic receipt');
          const sent = await executeWithIsolatedSelection(params, dispatch);
          const store = new SelectionIsolationStore();
          const created = evaluate(store, sources);

          expect(isolated.ok, signature).toBe(!shouldBlock);
          expect(sent.ok, signature).toBe(!shouldBlock);
          expect(created.ok, signature).toBe(!shouldBlock);
          const bundle = created.bundle;
          if (bundle === undefined) throw new Error(`missing stored result: ${signature}`);

          if (action.probe === 'stale') {
            expect(remove(store, bundle, target.itemId, 0)).toMatchObject({
              ok: false, status: 412, code: 'PRECONDITION_VERSION_MISMATCH',
            });
          } else if (action.probe === 'missing') {
            expect(remove(store, bundle, 'unknown')).toMatchObject({
              ok: false, status: 422, code: 'ITEM_NOT_FOUND',
            });
          }
          expect(store.listAuthorizedBundles(actor)).toEqual([bundle]);
          const removed = remove(store, bundle, target.itemId);
          if (shouldBlock) {
            expect(isolated).toMatchObject({
              ok: false, code: blockedCode, outboundRequestsSent: 0,
              metrics: { selectedBytes: 0, outboundPayloadBytes: 0 },
            });
            expect(sent).toMatchObject({
              ok: false, code: blockedCode, outboundRequestsSent: 0, outboundResponse: null,
              proof: { outboundBlocked: true, outboundPayloadBytes: 0 },
            });
            expect(dispatch).not.toHaveBeenCalled();
            expect(created).toMatchObject({ ok: false, status: 422, code: blockedCode });
            expectStored(bundle, [], 1);
            expect(removed).toMatchObject({ ok: false, status: 422, code: 'ITEM_NOT_FOUND' });
            expect(store.listAuthorizedBundles(actor)).toEqual([bundle]);
          } else {
            expect(isolated).toMatchObject({ ok: true, bundleSha256: expectedDigest(expected) });
            expect(sent).toMatchObject({ ok: true, outboundRequestsSent: 1, outboundResponse: 'synthetic receipt' });
            expect(dispatch).toHaveBeenCalledTimes(1);
            const [call] = dispatch.mock.calls;
            if (call === undefined) throw new Error(`missing dispatch: ${signature}`);
            expectDispatched(call[0], expected);
            expectStored(bundle, expected, 1);
            if (!removed.ok) throw new Error(`removal failed: ${signature}: ${removed.message}`);
            expectStored(removed.bundle, expected.filter((_, index) => index !== targetIndex), 2);
            expect(store.listAuthorizedBundles(actor)).toEqual([removed.bundle]);
          }
          checked += 1;
        }
      }
    }
  }

  expect(signatures.size).toBe(checked);
  expect(checked).toBeGreaterThanOrEqual(1024);
  console.log(`R7G_CASES=${checked}`);
}, 30_000);
