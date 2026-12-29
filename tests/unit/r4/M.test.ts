import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { InMemoryAgentRepository } from '@/domain/agents/repository';
import type { DraftBotFromNaturalLanguageInput } from '@/domain/agents/service';

const input = {
  tenantId: 'tenant_r4m_synthetic',
  projectId: 'project_r4m_synthetic',
  createdByActorId: 'actor_r4m_synthetic',
  naturalLanguagePrompt: '把合成培训笔记整理成三道复习题，每题附答案。',
} satisfies DraftBotFromNaturalLanguageInput;

const previewFlags = {
  previewOnly: true,
  saved: false,
  autoAuthorized: false,
  requiresExplicitSave: true,
} as const;

async function setup(hasNodeRandomUUID: boolean) {
  if (!hasNodeRandomUUID) {
    vi.doMock('node:crypto', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:crypto')>()),
      randomUUID: undefined,
    }));
  }
  const nodeCrypto = await import('node:crypto');
  expect(typeof nodeCrypto.randomUUID).toBe(
    hasNodeRandomUUID ? 'function' : 'undefined',
  );

  const { AgentLifecycleService } = await import('@/domain/agents/service');
  const repository = new InMemoryAgentRepository();
  const saveNewBot = vi.spyOn(repository, 'saveNewBot');
  const updateBot = vi.spyOn(repository, 'updateBot');
  const service = new AgentLifecycleService(repository);

  return {
    service,
    async expectNoWrites() {
      expect(saveNewBot).not.toHaveBeenCalled();
      expect(updateBot).not.toHaveBeenCalled();
      expect(await service.listBots(input.tenantId)).toEqual([]);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('node:crypto');
  vi.resetModules();
});

describe.each([
  {
    runtime: 'browser condition without node:crypto.randomUUID',
    hasNodeRandomUUID: false,
  },
  { runtime: 'normal Node', hasNodeRandomUUID: true },
])('US-009 preview draft under $runtime', ({ hasNodeRandomUUID }) => {
  it('returns two distinct preview-only drafts with the existing ID format and no writes', async () => {
    const { service, expectNoWrites } = await setup(hasNodeRandomUUID);
    const nativeRandomUUID = vi.spyOn(globalThis.crypto, 'randomUUID');
    const first = service.draftBotFromNaturalLanguage(input);
    const second = service.draftBotFromNaturalLanguage(input);

    expectTypeOf<Readonly<Pick<typeof first, keyof typeof previewFlags>>>()
      .toEqualTypeOf<typeof previewFlags>();
    for (const draft of [first, second]) {
      expect(draft).toMatchObject(previewFlags);
      expect(draft.draftId).toMatch(/^drf_[0-9a-f]{12}$/);
    }
    expect(first.draftId).not.toBe(second.draftId);
    if (!hasNodeRandomUUID) expect(nativeRandomUUID).toHaveBeenCalledTimes(2);
    await expectNoWrites();
  });

  it('rejects short input and unauthorized drafting before generating an ID or writing', async () => {
    const { service, expectNoWrites } = await setup(hasNodeRandomUUID);
    const nativeRandomUUID = vi.spyOn(globalThis.crypto, 'randomUUID');

    expect(() =>
      service.draftBotFromNaturalLanguage({ ...input, naturalLanguagePrompt: '短' }),
    ).toThrow(expect.objectContaining({ code: 'BOT_VALIDATION_FAILED', httpStatus: 422 }));
    expect(() =>
      service.draftBotFromNaturalLanguage({ ...input, modelDraftingAuthorized: false }),
    ).toThrow(expect.objectContaining({ code: 'BOT_UNAUTHORIZED_EXECUTION', httpStatus: 403 }));

    expect(nativeRandomUUID).not.toHaveBeenCalled();
    await expectNoWrites();
  });
});
