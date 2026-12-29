import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createWorkspaceInputAdapter,
  createWorktreeTerminalRouter,
  type BoundWorkspaceImage,
  type WorkspaceImageRead,
  type WorkspaceImageReference,
  type WorkspaceInputDraft,
  type WorkspaceInputMessage,
  type WorkspaceInputPorts,
  type WorkspaceInputSelection,
  type WorkspaceInputTarget,
  type WorktreeTerminalEvent,
  type WorktreeTerminalPort,
  type WorktreeTerminalSession,
} from '../adapters/workspace-input';
import type { ComposerAttachment, TerminalChunk } from '../types';

const target = Object.freeze({
  worktreeId: 'synthetic-tree-a',
  sessionId: 'synthetic-chat-a',
  recipientId: 'synthetic-recipient-a',
});
const otherTargets = [
  { ...target, worktreeId: 'synthetic-tree-b' },
  { ...target, sessionId: 'synthetic-chat-b' },
  { ...target, recipientId: 'synthetic-recipient-b' },
];
const imageBytes = Uint8Array.from(atob(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQMgn7DwAClAGcHVtGXwAAAABJRU5ErkJggg==',
), (character) => character.charCodeAt(0));

function screenshot(id = 'synthetic-image'): ComposerAttachment {
  const file = new File([imageBytes], 'synthetic-pixel.png', { type: 'image/png' });
  return {
    id,
    kind: 'image',
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: 'blob:synthetic-preview-only',
    file,
  };
}

function parityShot(id: string, rgb: '112233' | '332211'): ComposerAttachment {
  const encoded = {
    '112233': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQVDIGAACuAGcVHqFfAAAAAElFTkSuQmCC',
    '332211': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwVhIEAADyAGcyGWvCAAAAAElFTkSuQmCC',
  }[rgb];
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const file = new File([bytes], 'shot.png', { type: 'image/png' });
  return {
    ...screenshot(id),
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

function readBytes(content: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
      else reject(new Error('Synthetic receiver did not get image bytes'));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(content);
  });
}

function workspaceFixture() {
  let revision = 0;
  let selection: WorkspaceInputSelection | null = { target, revision };
  let now = 1000;
  const expiresAt = 2000;
  let imageSequence = 0;
  const stored = new Map<string, Extract<WorkspaceImageRead, { status: 'readable' }>>();
  const delivered: WorkspaceInputMessage[] = [];
  const capabilities = vi.fn<WorkspaceInputPorts['getImageCapabilities']>(() => ({
    mimeTypes: ['image/png'],
    maxBytes: 4096,
  }));
  const storeImage = vi.fn<WorkspaceInputPorts['storeImage']>(async (destination, content) => {
    const contentId = `synthetic_${++imageSequence}`;
    const receipt = { contentId, target: destination, expiresAt };
    stored.set(contentId, { status: 'readable', receipt, content });
    return receipt;
  });
  const receiveReference: WorkspaceInputPorts['readImage'] = async (destination, contentId) => {
    const entry = stored.get(contentId);
    if (!entry) return { status: 'blocked', reason: 'attachment-unreadable' };
    const bound = entry.receipt.target;
    if (bound.worktreeId !== destination.worktreeId
      || bound.sessionId !== destination.sessionId
      || bound.recipientId !== destination.recipientId) {
      return { status: 'blocked', reason: 'wrong-target' };
    }
    if (now >= entry.receipt.expiresAt) return { status: 'blocked', reason: 'attachment-expired' };
    return entry;
  };
  const readImage = vi.fn(receiveReference);
  const send = vi.fn<WorkspaceInputPorts['send']>(async (message) => {
    const wire: WorkspaceInputMessage = JSON.parse(JSON.stringify(message));
    for (const reference of wire.attachments) {
      const read = await receiveReference(wire.target, reference.contentId);
      if (read.status === 'blocked') return { status: 'rejected', reason: read.reason };
    }
    delivered.push(wire);
    return { status: 'accepted' };
  });
  const adapter = createWorkspaceInputAdapter({
    getSelection: () => selection,
    getImageCapabilities: capabilities,
    storeImage,
    readImage,
    send,
    now: () => now,
  });
  return {
    adapter,
    capabilities,
    storeImage,
    readImage,
    receiveReference,
    send,
    stored,
    delivered,
    expiresAt,
    advanceTo: (instant: number) => { now = instant; },
    select: (destination: WorkspaceInputTarget | null) => {
      revision += 1;
      selection = destination ? { target: destination, revision } : null;
    },
  };
}

async function bind(fixture: ReturnType<typeof workspaceFixture>, source = screenshot()) {
  const result = await fixture.adapter.bindImage(target, source);
  if (result.status !== 'bound') throw new Error(`Expected image binding, got ${result.reason}`);
  return result.attachment;
}

function draftWith(...attachments: BoundWorkspaceImage[]): WorkspaceInputDraft {
  return Object.freeze({
    target,
    text: '  synthetic draft  ',
    mentions: Object.freeze(['synthetic-note.md']),
    attachments: Object.freeze(attachments),
  });
}

function expectBlocked(
  result: Awaited<ReturnType<ReturnType<typeof createWorkspaceInputAdapter>['submit']>>,
  draft: WorkspaceInputDraft,
  reason: string,
  attachmentId?: string,
) {
  expect(result).toMatchObject({ status: 'blocked', reason });
  if (result.status !== 'blocked') throw new Error('Expected the original draft to be returned');
  expect(result.draft).toBe(draft);
  expect(result.attachmentId).toBe(attachmentId);
}

function output(session: WorktreeTerminalSession, id: string): WorktreeTerminalEvent {
  return { session, kind: 'output', chunk: { id, stream: 'stdout', text: `synthetic ${id}` } };
}

function terminalFixture() {
  const write = vi.fn<WorktreeTerminalPort['write']>();
  const cancel = vi.fn<WorktreeTerminalPort['cancel']>();
  const router = createWorktreeTerminalRouter({ write, cancel });
  const treeA = vi.fn<(event: WorktreeTerminalEvent) => void>();
  const treeB = vi.fn<(event: WorktreeTerminalEvent) => void>();
  const a = router.bind('synthetic-tree-a', 'reused-host-session', treeA);
  const b = router.bind('synthetic-tree-b', 'reused-host-session', treeB);
  return { router, write, cancel, treeA, treeB, a, b };
}

describe('workspace-input attachment parity', () => {
  it('enforces the source, reference and terminal event type boundaries', () => {
    expectTypeOf<ComposerAttachment>().not.toMatchTypeOf<BoundWorkspaceImage>();
    expectTypeOf<Extract<keyof WorkspaceImageReference, 'file' | 'previewUrl'>>().toEqualTypeOf<never>();
    expectTypeOf<TerminalChunk>().not.toMatchTypeOf<WorktreeTerminalEvent>();
  });

  it('sends a screenshot-only draft as a reference readable by the bound recipient after JSON transport', async () => {
    const fixture = workspaceFixture();
    const source = screenshot();
    const attachment = await bind(fixture, source);
    const draft = { ...draftWith(attachment), text: '' };
    await expect(fixture.adapter.submit(draft)).resolves.toEqual({ status: 'sent' });
    expect(fixture.storeImage).toHaveBeenCalledWith(target, source.file);
    expect(fixture.readImage).toHaveBeenCalledExactlyOnceWith(target, attachment.reference.contentId);
    expect(fixture.delivered).toEqual([{
      target,
      text: '',
      mentions: draft.mentions,
      attachments: [{
        kind: 'image',
        name: source.name,
        mimeType: source.mimeType,
        sizeBytes: source.sizeBytes,
        target,
        contentId: attachment.reference.contentId,
        expiresAt: fixture.expiresAt,
      }],
    }]);

    const wire = fixture.delivered[0];
    const reference = wire?.attachments[0];
    if (!wire || !reference) throw new Error('Missing synthetic delivery');
    const read = await fixture.receiveReference(wire.target, reference.contentId);
    if (read.status !== 'readable') throw new Error('Receiver could not read synthetic content');
    expect(await readBytes(read.content)).toEqual(imageBytes);
    for (const wrongTarget of otherTargets) {
      await expect(fixture.receiveReference(wrongTarget, reference.contentId))
        .resolves.toEqual({ status: 'blocked', reason: 'wrong-target' });
    }
  });

  it('R3E v2 control: sends two correct same-metadata PNGs exactly once', async () => {
    const fixture = workspaceFixture();
    const first = await bind(fixture, parityShot('synthetic-first', '112233'));
    const second = await bind(fixture, parityShot('synthetic-second', '332211'));
    const draft = draftWith(first, second);
    const metadata = { name: 'shot.png', mimeType: 'image/png', sizeBytes: 69 };
    expect(first.reference).toMatchObject(metadata);
    expect(second.reference).toMatchObject(metadata);
    expect(first.reference.contentId).not.toBe(second.reference.contentId);

    const stored = fixture.stored.get(second.reference.contentId);
    if (!stored) throw new Error('Missing synthetic image');
    const secondBytes = await readBytes(stored.content);
    const matchingCopy = new Blob([new Uint8Array(secondBytes)], { type: 'image/png' });
    expect(matchingCopy).not.toBe(second.source.file);
    fixture.stored.set(second.reference.contentId, { ...stored, content: matchingCopy });

    await expect(fixture.adapter.submit(draft)).resolves.toEqual({ status: 'sent' });
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.delivered[0]?.attachments).toEqual([first.reference, second.reference]);
  });

  it('R3E v2 negative: blocks same-metadata PNG substitution before sending', async () => {
    const fixture = workspaceFixture();
    const first = await bind(fixture, parityShot('synthetic-first', '112233'));
    const second = await bind(fixture, parityShot('synthetic-second', '332211'));
    const draft = draftWith(first, second);
    const firstStored = fixture.stored.get(first.reference.contentId);
    const secondStored = fixture.stored.get(second.reference.contentId);
    if (!firstStored || !secondStored) throw new Error('Missing synthetic image');
    expect(firstStored.content).toMatchObject({ size: 69, type: 'image/png' });
    expect(secondStored.content).toMatchObject({ size: 69, type: 'image/png' });
    expect(await readBytes(firstStored.content)).not.toEqual(await readBytes(secondStored.content));

    fixture.stored.set(second.reference.contentId, { ...secondStored, content: firstStored.content });
    expect(fixture.stored.get(second.reference.contentId)?.receipt).toBe(secondStored.receipt);
    const result = await fixture.adapter.submit(draft);

    expect.soft(result).toEqual({
      status: 'blocked',
      reason: 'attachment-content-mismatch',
      attachmentId: 'synthetic-second',
      draft,
    });
    expect.soft(fixture.send).not.toHaveBeenCalled();
    if (result.status === 'blocked') {
      expect(result.draft).toBe(draft);
      expect(result.draft.attachments[1]?.source).toBe(second.source);
      expect(result.draft.attachments[1]?.source.file).toBe(secondStored.content);
    }
    expect(fixture.readImage.mock.calls).toEqual([
      [target, first.reference.contentId],
      [target, second.reference.contentId],
    ]);
  });

  it('compares with binding-time bytes after the local draft file is reassigned', async () => {
    const fixture = workspaceFixture();
    const source = parityShot('synthetic-original', '332211');
    const attachment = await bind(fixture, source);
    const draft = draftWith(attachment);
    const stored = fixture.stored.get(attachment.reference.contentId);
    const replacement = parityShot('synthetic-replacement', '112233').file;
    if (!stored || !replacement) throw new Error('Missing synthetic image');
    source.file = replacement;
    fixture.stored.set(attachment.reference.contentId, { ...stored, content: replacement });

    expectBlocked(await fixture.adapter.submit(draft), draft, 'attachment-content-mismatch', source.id);
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it.each(['target switch', 'expiry'] as const)(
    'blocks %s that occurs while awaiting receiver bytes',
    async (change) => {
      const fixture = workspaceFixture();
      const attachment = await bind(fixture, parityShot('synthetic-pending', '332211'));
      const draft = draftWith(attachment);
      const stored = fixture.stored.get(attachment.reference.contentId);
      if (!stored) throw new Error('Missing synthetic image');
      const bytes = new Uint8Array(await readBytes(stored.content));
      const content = new Blob([bytes], { type: 'image/png' });
      const arrayBuffer = vi.fn(async () => {
        await Promise.resolve();
        if (change === 'expiry') {
          fixture.advanceTo(fixture.expiresAt);
        } else {
          fixture.select(otherTargets[0] ?? null);
          fixture.select(target);
        }
        return bytes.buffer;
      });
      Object.defineProperty(content, 'arrayBuffer', { value: arrayBuffer });
      fixture.stored.set(attachment.reference.contentId, { ...stored, content });

      const result = await fixture.adapter.submit(draft);
      expect(arrayBuffer).toHaveBeenCalledTimes(1);
      if (change === 'expiry') {
        expectBlocked(result, draft, 'attachment-expired', attachment.source.id);
      } else {
        expectBlocked(result, draft, 'wrong-target');
      }
      expect(fixture.send).not.toHaveBeenCalled();
    },
  );

  it('allows text without image capability and blocks an empty draft', async () => {
    const fixture = workspaceFixture();
    fixture.capabilities.mockReturnValue(null);
    await expect(fixture.adapter.submit(draftWith())).resolves.toEqual({ status: 'sent' });
    expect(fixture.delivered[0]).toEqual({ target, text: '  synthetic draft  ', mentions: ['synthetic-note.md'], attachments: [] });
    const empty = { ...draftWith(), text: '  ' };
    expectBlocked(await fixture.adapter.submit(empty), empty, 'empty-draft');
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.capabilities).not.toHaveBeenCalled();
  });

  it('blocks preview-only sources and unsupported recipients before publication', async () => {
    const fixture = workspaceFixture();
    const source = screenshot();
    const previewOnly = { ...source, file: undefined };
    const missing = await fixture.adapter.bindImage(target, previewOnly);
    expect(missing).toEqual({ status: 'blocked', reason: 'attachment-unreadable', source: previewOnly });
    fixture.capabilities.mockReturnValue(null);
    const unsupported = await fixture.adapter.bindImage(target, source);
    expect(unsupported).toEqual({ status: 'blocked', reason: 'image-unsupported', source });
    expect(fixture.storeImage).not.toHaveBeenCalled();
  });

  it('rejects a published preview URL or receipt for a different target', async () => {
    const fixture = workspaceFixture();
    const source = screenshot();
    fixture.storeImage.mockResolvedValueOnce({
      target, contentId: source.previewUrl, expiresAt: fixture.expiresAt,
    });
    expect(await fixture.adapter.bindImage(target, source))
      .toEqual({ status: 'blocked', reason: 'attachment-unreadable', source });
    fixture.storeImage.mockResolvedValueOnce({
      target: { ...target, sessionId: 'synthetic-chat-b' }, contentId: 'synthetic_ref', expiresAt: fixture.expiresAt,
    });
    expect(await fixture.adapter.bindImage(target, source))
      .toEqual({ status: 'blocked', reason: 'wrong-target', source });
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('blocks malformed handles and invalid clock values before delivery', async () => {
    const fixture = workspaceFixture();
    const source = screenshot();
    fixture.storeImage.mockResolvedValueOnce({
      target, contentId: 'synthetic_ref\n', expiresAt: fixture.expiresAt,
    });
    expect.soft(await fixture.adapter.bindImage(target, source))
      .toEqual({ status: 'blocked', reason: 'attachment-unreadable', source });
    const draft = draftWith(await bind(fixture));
    fixture.advanceTo(Number.NaN);
    const result = await fixture.adapter.submit(draft);
    expect.soft(result).toEqual({ status: 'blocked', reason: 'preflight-failed', draft });
    expect.soft(fixture.send).not.toHaveBeenCalled();
  });

  it('projects reference fields explicitly and omits extra local fields', async () => {
    const fixture = workspaceFixture();
    const source = screenshot();
    const attachment = await bind(fixture, source);
    const withLocalFields = {
      ...attachment,
      reference: { ...attachment.reference, previewUrl: source.previewUrl, file: source.file },
    };
    await expect(fixture.adapter.submit(draftWith(withLocalFields))).resolves.toEqual({ status: 'sent' });
    expect(fixture.delivered[0]?.attachments).toEqual([attachment.reference]);
  });

  it.each(otherTargets)('rejects target drift and cross-target attachment reuse for %j', async (otherTarget) => {
    const fixture = workspaceFixture();
    const attachment = await bind(fixture);
    const draft = draftWith(attachment);
    fixture.select(otherTarget);
    expectBlocked(await fixture.adapter.submit(draft), draft, 'wrong-target');
    const reboundDraft = { ...draft, target: otherTarget };
    expectBlocked(await fixture.adapter.submit(reboundDraft), reboundDraft, 'wrong-target', attachment.source.id);
    expect(fixture.readImage).not.toHaveBeenCalled();
    expect(fixture.send).not.toHaveBeenCalled();
    expect(draft.attachments[0]?.source.file).toBe(attachment.source.file);
  });

  it('rejects a selection switch away and back during asynchronous preflight', async () => {
    const fixture = workspaceFixture();
    const attachment = await bind(fixture);
    const draft = draftWith(attachment);
    fixture.readImage.mockImplementationOnce(async (destination, contentId) => {
      fixture.select(otherTargets[0] ?? null);
      fixture.select(target);
      return fixture.receiveReference(destination, contentId);
    });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'wrong-target');
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('blocks expiry at the boundary, even when it occurs after a readable response', async () => {
    const fixture = workspaceFixture();
    const attachment = await bind(fixture);
    const draft = draftWith(attachment);
    fixture.readImage.mockImplementationOnce(async (destination, contentId) => {
      const readable = await fixture.receiveReference(destination, contentId);
      fixture.advanceTo(fixture.expiresAt);
      return readable;
    });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'attachment-expired', attachment.source.id);
    expectBlocked(await fixture.adapter.submit(draft), draft, 'attachment-expired', attachment.source.id);
    expect(fixture.readImage).toHaveBeenCalledTimes(1);
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('checks MIME and size at dispatch and checks capability again after reading', async () => {
    const fixture = workspaceFixture();
    const attachment = await bind(fixture);
    const draft = draftWith(attachment);
    fixture.capabilities.mockReturnValueOnce({ mimeTypes: ['image/jpeg'], maxBytes: 4096 });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'image-unsupported', attachment.source.id);
    fixture.capabilities.mockReturnValueOnce({ mimeTypes: ['image/png'], maxBytes: 1 });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'image-too-large', attachment.source.id);
    fixture.readImage.mockImplementationOnce(async (destination, contentId) => {
      fixture.capabilities.mockReturnValue(null);
      return fixture.receiveReference(destination, contentId);
    });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'image-unsupported', attachment.source.id);
    expect(fixture.readImage).toHaveBeenCalledTimes(1);
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('keeps a multi-image draft intact if any receiver reference is unreadable', async () => {
    const fixture = workspaceFixture();
    const readable = await bind(fixture, screenshot('synthetic-first'));
    const missing = await bind(fixture, screenshot('synthetic-second'));
    const draft = draftWith(readable, missing);
    fixture.stored.delete(missing.reference.contentId);

    expectBlocked(await fixture.adapter.submit(draft), draft, 'attachment-unreadable', 'synthetic-second');
    expect(fixture.readImage.mock.calls.map((call) => call[1]))
      .toEqual([readable.reference.contentId, missing.reference.contentId]);
    expect(fixture.send).not.toHaveBeenCalled();
    expect(draft.attachments).toEqual([readable, missing]);
  });

  it('rejects mismatched receiver data and reports an unreachable preflight', async () => {
    const fixture = workspaceFixture();
    const attachment = await bind(fixture);
    const draft = draftWith(attachment);
    fixture.readImage.mockResolvedValueOnce({
      status: 'readable',
      receipt: attachment.reference,
      content: new Blob(['wrong-size'], { type: 'image/png' }),
    });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'attachment-unreadable', attachment.source.id);
    fixture.readImage.mockResolvedValueOnce({
      status: 'readable',
      receipt: { ...attachment.reference, contentId: 'synthetic_wrong' },
      content: new Blob([imageBytes], { type: 'image/png' }),
    });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'attachment-unreadable', attachment.source.id);
    fixture.readImage.mockRejectedValueOnce(new Error('Synthetic read unavailable'));
    expectBlocked(await fixture.adapter.submit(draft), draft, 'preflight-failed');
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it('preserves the draft on receiver rejection and never retries ambiguous delivery', async () => {
    const fixture = workspaceFixture();
    const draft = draftWith(await bind(fixture));
    fixture.send.mockResolvedValueOnce({ status: 'rejected', reason: 'attachment-expired' });
    expectBlocked(await fixture.adapter.submit(draft), draft, 'attachment-expired');
    fixture.send.mockRejectedValueOnce(new Error('Synthetic transport lost acknowledgment'));
    expectBlocked(await fixture.adapter.submit(draft), draft, 'delivery-unknown');
    expect(fixture.send).toHaveBeenCalledTimes(2);
  });
});

describe('workspace-input terminal parity', () => {
  it('routes input and output to both worktrees with the same host session ID', async () => {
    const { router, write, treeA, treeB, a, b } = terminalFixture();
    const eventA = output({ ...a }, 'a');
    const eventB = output({ ...b }, 'b');
    expect(router.receive(eventB)).toBe('routed');
    expect(router.receive(eventA)).toBe('routed');
    expect(router.receive(output({ ...a, worktreeId: b.worktreeId }, 'foreign-tree'))).toBe('stale-session');
    expect(router.receive(output({ ...a, sessionId: 'foreign-session' }, 'foreign-session'))).toBe('stale-session');
    expect(treeA).toHaveBeenCalledExactlyOnceWith(eventA);
    expect(treeB).toHaveBeenCalledExactlyOnceWith(eventB);
    await expect(router.write({ ...a }, 'synthetic-input-a')).resolves.toBe('written');
    await expect(router.write({ ...b }, 'synthetic-input-b')).resolves.toBe('written');
    expect(write.mock.calls).toEqual([[a, 'synthetic-input-a'], [b, 'synthetic-input-b']]);
  });

  it('drops canceled output before acknowledgment while leaving the other worktree active', async () => {
    const { router, cancel, write, treeA, treeB, a, b } = terminalFixture();
    let acknowledge = () => {};
    cancel.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    const waiting = router.cancel(a);

    expect(cancel).toHaveBeenCalledExactlyOnceWith(a);
    expect(router.receive(output(a, 'late-a'))).toBe('stale-session');
    expect(router.receive({ kind: 'exit', session: a, exitCode: 1 })).toBe('stale-session');
    await expect(router.write(a, 'late-input-a')).resolves.toBe('stale-session');
    await expect(router.cancel(a)).resolves.toBe('stale-session');
    await expect(router.write(b, 'synthetic-input-b')).resolves.toBe('written');
    expect(write).toHaveBeenCalledExactlyOnceWith(b, 'synthetic-input-b');
    expect(router.receive(output(b, 'b-during-cancel'))).toBe('routed');
    expect(treeA).not.toHaveBeenCalled();
    expect(treeB).toHaveBeenCalledTimes(1);
    acknowledge();
    await expect(waiting).resolves.toBe('cancel-requested');
  });

  it('never restores a failed cancellation and keeps the other session writable', async () => {
    const { router, cancel, treeA, a, b } = terminalFixture();
    cancel.mockRejectedValueOnce(new Error('Synthetic cancellation failure'));
    await expect(router.cancel(a)).resolves.toBe('cancel-failed');
    expect(router.receive(output(a, 'late-after-failure'))).toBe('stale-session');
    expect(treeA).not.toHaveBeenCalled();
    await expect(router.write(b, 'synthetic-input-b')).resolves.toBe('written');
  });

  it('drops replaced generations, routes the current exit once, and discards post-exit data', async () => {
    const { router, cancel, write, treeA, a } = terminalFixture();
    const nextSink = vi.fn();
    const next = router.bind(a.worktreeId, a.sessionId, nextSink);
    expect(next.generation).not.toBe(a.generation);
    expect(router.detach(a)).toBe(false);
    expect(router.receive(output(a, 'stale-a'))).toBe('stale-session');
    expect(router.receive({ kind: 'exit', session: a, exitCode: 2 })).toBe('stale-session');
    await expect(router.cancel(a)).resolves.toBe('stale-session');
    await expect(router.write(a, 'stale-input')).resolves.toBe('stale-session');
    expect(treeA).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    const current = output(next, 'next-a');
    const exit = { kind: 'exit', session: next, exitCode: 0 } as const;
    expect(router.receive(current)).toBe('routed');
    expect(router.receive(exit)).toBe('routed');
    expect(router.receive(exit)).toBe('stale-session');
    expect(router.receive(output(next, 'post-exit'))).toBe('stale-session');
    expect(nextSink.mock.calls).toEqual([[current], [exit]]);
  });

  it('does not let a pending cancellation invalidate a replacement on the same tree', async () => {
    const { router, cancel, a } = terminalFixture();
    let acknowledge = () => {};
    cancel.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    const waiting = router.cancel(a);
    const sink = vi.fn();
    const next = router.bind(a.worktreeId, a.sessionId, sink);
    acknowledge();
    await expect(waiting).resolves.toBe('cancel-requested');
    expect(cancel).toHaveBeenCalledExactlyOnceWith(a);
    expect(router.receive(output(next, 'replacement'))).toBe('routed');
    expect(router.detach(next)).toBe(true);
    expect(router.receive(output(next, 'after-detach'))).toBe('stale-session');
    expect(sink).toHaveBeenCalledTimes(1);
  });
});
