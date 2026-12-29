import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionEnhanceP2Engine,
  type LocalUnsentDraft,
} from '@/domain/conversations/session-enhance-p2';

type DraftIdentity = Parameters<SessionEnhanceP2Engine['getLocalUnsentDraft']>[0];
type DraftPayload = Pick<
  Parameters<SessionEnhanceP2Engine['saveLocalUnsentDraft']>[0],
  'draftText' | 'referencedCitationIds' | 'attachedImageIds' | 'preSelectedModelId'
>;
type MutationSource = 'input' | 'save' | 'read' | 'save-and-read';

const identity: DraftIdentity = {
  tenantId: 'tenant-synth',
  actorId: 'actor-synth',
  botId: 'bot-synth',
  deviceId: 'mobile',
  conversationId: 'thread:a',
};
const initialTime = '2026-12-28T01:00:00.000Z';
const editTime = '2026-12-28T02:00:00.000Z';
const payloads: readonly DraftPayload[] = [
  { draftText: '', referencedCitationIds: ['cite-draft'], preSelectedModelId: 'model-a' },
  { draftText: '图片备注', attachedImageIds: ['img-cover'], preSelectedModelId: 'model-b' },
  {
    draftText: '引用顺序',
    referencedCitationIds: ['cite-2', 'cite-1', 'cite-2'],
    attachedImageIds: [],
    preSelectedModelId: 'model-a',
  },
  {
    draftText: '附件顺序\n二行',
    referencedCitationIds: ['cite-3'],
    attachedImageIds: ['img-2', 'img-1', 'img-2'],
    preSelectedModelId: 'model-c',
  },
];
const peerPayload: DraftPayload = {
  draftText: '另一份未发送稿',
  referencedCitationIds: ['cite-peer'],
  attachedImageIds: ['img-peer'],
  preSelectedModelId: 'model-peer',
};
const replacement: DraftPayload = { draftText: '清除附件后重存', preSelectedModelId: 'model-edit' };

function expectedDraft(owner: DraftIdentity, content: DraftPayload, updatedAt = initialTime) {
  return {
    ...owner,
    draftText: content.draftText,
    referencedCitationIds: content.referencedCitationIds ?? [],
    attachedImageIds: content.attachedImageIds ?? [],
    preSelectedModelId: content.preSelectedModelId,
    inferenceCallsExecuted: 0,
    updatedAt,
    draftKey: expect.any(String),
  };
}

function read(engine: SessionEnhanceP2Engine, owner: DraftIdentity): LocalUnsentDraft {
  const draft = engine.getLocalUnsentDraft(owner);
  if (draft === null) throw new Error('Expected a draft for this exact identity');
  return draft;
}

function mutatePayload(payload: DraftPayload) {
  payload.draftText = 'caller edit';
  payload.referencedCitationIds?.splice(0, 1, 'cite-caller');
  payload.attachedImageIds?.push('img-caller');
  payload.preSelectedModelId = 'model-caller';
}

function mutateSnapshot(draft: LocalUnsentDraft) {
  mutatePayload(draft);
  draft.tenantId = 'different-tenant';
  draft.draftKey = 'different-key';
  draft.updatedAt = editTime;
}

const boundaries = [
  ['tenantId', 'actorId'],
  ['actorId', 'botId'],
  ['botId', 'deviceId'],
  ['deviceId', 'conversationId'],
] as const satisfies readonly (readonly [keyof DraftIdentity, keyof DraftIdentity])[];

const valueTriples = [
  ['mobile', 'thread', 'a'],
  ['', 'segment', ''],
  ['端📱', '中"间\\段', '会话'],
  ['slot\u0000', 'two:segments', '\n\uD800'],
] as const;

const scopePairs = boundaries.flatMap(([left, right]) =>
  valueTriples.map(([first, middle, last]) => ({
    boundary: [left, right],
    owners: [
      { ...identity, [left]: first, [right]: middle + ':' + last },
      { ...identity, [left]: first + ':' + middle, [right]: last },
    ] as const,
  })),
);

const workflows = [
  { order: [0, 1], overwrite: false },
  { order: [0, 1], overwrite: true },
  { order: [1, 0], overwrite: false },
  { order: [1, 0], overwrite: true },
] as const;
const mutationSources: readonly MutationSource[] = ['input', 'save', 'read', 'save-and-read'];

function checkWorkflow(
  owners: readonly [DraftIdentity, DraftIdentity],
  { order: [first, second], overwrite }: (typeof workflows)[number],
  mutation: MutationSource,
  primary: DraftPayload,
  scenario: string,
) {
  const engine = new SessionEnhanceP2Engine();
  const contents = [primary, peerPayload] as const;
  const expected = [
    expectedDraft(owners[0], contents[0]),
    expectedDraft(owners[1], contents[1]),
  ] as const;

  function save(index: 0 | 1, expectedVersion: number) {
    const input = {
      ...owners[index],
      ...structuredClone(contents[index]),
      now: initialTime,
    };
    const { draft, version } = engine.saveLocalUnsentDraft(input);
    expect(version).toBe(expectedVersion);
    expect(draft).toEqual(expected[index]);
    const key = draft.draftKey;
    if (mutation === 'input') mutatePayload(input);
    if (mutation === 'save' || mutation === 'save-and-read') mutateSnapshot(draft);
    const restored = read(engine, owners[index]);
    expect(restored).toEqual({ ...expected[index], draftKey: key });
    if (mutation === 'read' || mutation === 'save-and-read') mutateSnapshot(restored);
    return key;
  }

  expect(engine.getLocalUnsentDraft(owners[first])).toBeNull();
  expect(engine.getLocalUnsentDraft(owners[second])).toBeNull();
  const firstKey = save(first, 2);
  expect(engine.getLocalUnsentDraft(owners[second]), scenario).toBeNull();
  const sameTenant = owners[first].tenantId === owners[second].tenantId;
  const secondKey = save(second, sameTenant ? 3 : 2);
  expect(secondKey).not.toBe(firstKey);

  const firstRead = read(engine, owners[first]);
  expect(firstRead).toEqual({ ...expected[first], draftKey: firstKey });
  expect(read(engine, owners[second])).toEqual({ ...expected[second], draftKey: secondKey });

  if (overwrite) {
    const updated = { ...expectedDraft(owners[first], replacement, editTime), draftKey: firstKey };
    const result = engine.saveLocalUnsentDraft({
      ...owners[first],
      ...replacement,
      now: editTime,
    });
    expect(result).toEqual({ draft: updated, version: sameTenant ? 4 : 3 });
    expect(read(engine, owners[first])).toEqual(updated);
    expect(read(engine, owners[second])).toEqual({ ...expected[second], draftKey: secondKey });
    expect(firstRead).toEqual({ ...expected[first], draftKey: firstKey });
  }
}

describe('R7E local unsent draft', () => {
  const fetchBlocked = vi.fn(() => Promise.reject(new Error('Unexpected network request')));

  beforeEach(() => {
    fetchBlocked.mockClear();
    vi.stubGlobal('fetch', fetchBlocked);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    expect(fetchBlocked).not.toHaveBeenCalled();
  });

  it('control: restores on switch-back and misses when any one identity field changes', () => {
    const engine = new SessionEnhanceP2Engine();
    const { draft, version } = engine.saveLocalUnsentDraft({ ...identity, ...peerPayload, now: initialTime });
    const switches: DraftIdentity[] = [
      { ...identity, tenantId: 'another-tenant' },
      { ...identity, actorId: 'another-actor' },
      { ...identity, botId: 'another-bot' },
      { ...identity, deviceId: 'desktop' },
      { ...identity, conversationId: 'another-thread' },
    ];
    expect(version).toBe(2);
    for (const other of switches) {
      expect(engine.getLocalUnsentDraft(other)).toBeNull();
      expect(read(engine, identity)).toEqual({ ...expectedDraft(identity, peerPayload), draftKey: draft.draftKey });
    }
    expect(engine.getTenantVersion(identity.tenantId)).toBe(2);
    expect(engine.getTenantVersion('another-tenant')).toBe(1);
  });

  it('control: caller-owned input arrays stay detached and omitted arrays default to empty', () => {
    const engine = new SessionEnhanceP2Engine();
    const input = structuredClone(peerPayload);
    engine.saveLocalUnsentDraft({ ...identity, ...input, now: initialTime });
    mutatePayload(input);
    expect(read(engine, identity)).toEqual(expectedDraft(identity, peerPayload));

    engine.saveLocalUnsentDraft({ ...identity, ...replacement, now: editTime });
    expect(read(engine, identity)).toEqual(expectedDraft(identity, replacement, editTime));
  });

  it('control: tenant snapshots expose version changes without projecting local drafts', () => {
    const engine = new SessionEnhanceP2Engine();
    const other = { ...identity, tenantId: 'another-tenant' };
    const before = structuredClone(engine.getTenantSnapshot(identity.tenantId));
    const otherBefore = structuredClone(engine.getTenantSnapshot(other.tenantId));
    engine.saveLocalUnsentDraft({ ...identity, ...peerPayload, now: initialTime });
    expect(engine.getTenantSnapshot(identity.tenantId)).toEqual({ ...before, version: 2 });
    expect(engine.getTenantSnapshot(other.tenantId)).toEqual(otherBefore);
    expect(engine.getLocalUnsentDraft(other)).toBeNull();
    expect(read(engine, identity)).toEqual(expectedDraft(identity, peerPayload));
  });

  it('isolates mobile/thread:a from mobile:thread/a before and after both saves', () => {
    const engine = new SessionEnhanceP2Engine();
    const other = { ...identity, deviceId: 'mobile:thread', conversationId: 'a' };
    const first = engine.saveLocalUnsentDraft({ ...identity, ...peerPayload, now: initialTime });
    const beforeOwnSave = engine.getLocalUnsentDraft(other);
    const second = engine.saveLocalUnsentDraft({ ...other, ...replacement, now: editTime });

    expect(engine.getLocalUnsentDraft(identity)).toEqual(expectedDraft(identity, peerPayload));
    expect(beforeOwnSave).toBeNull();
    expect(engine.getLocalUnsentDraft(other)).toEqual(expectedDraft(other, replacement, editTime));
    expect(first.draft.draftKey).not.toBe(second.draft.draftKey);
  });

  it('does not let edits to a save result replace the stored object or its arrays', () => {
    const engine = new SessionEnhanceP2Engine();
    const { draft } = engine.saveLocalUnsentDraft({ ...identity, ...peerPayload, now: initialTime });
    const key = draft.draftKey;
    mutateSnapshot(draft);
    expect(read(engine, identity)).toEqual({ ...expectedDraft(identity, peerPayload), draftKey: key });
  });

  it('does not let edits to a read result affect another read result or future reads', () => {
    const engine = new SessionEnhanceP2Engine();
    const { draft } = engine.saveLocalUnsentDraft({ ...identity, ...peerPayload, now: initialTime });
    const expected = { ...expectedDraft(identity, peerPayload), draftKey: draft.draftKey };
    const edited = read(engine, identity);
    const retained = read(engine, identity);
    mutateSnapshot(edited);
    expect(read(engine, identity)).toEqual(expected);
    expect(retained).toEqual(expected);
  });

  it('checks a deterministic matrix of identity, ordering, ownership, and overwrite behaviors', () => {
    const semantics = new Set<string>();
    for (const { boundary, owners } of scopePairs) {
      for (const workflow of workflows) {
        for (const mutation of mutationSources) {
          for (const payload of payloads) {
            const scenario = JSON.stringify({ boundary, owners, workflow, mutation, payload });
            expect(semantics.has(scenario)).toBe(false);
            checkWorkflow(owners, workflow, mutation, payload, scenario);
            semantics.add(scenario);
          }
        }
      }
    }
    expect(semantics.size).toBe(1024);
    console.log('R7E_CASES=' + semantics.size);
  });
});
