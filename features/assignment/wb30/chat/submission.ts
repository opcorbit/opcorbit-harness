import type {
  ChatConversationRef,
  ChatDestination,
  ChatDraft,
  ChatExecutionChannelInfo,
  ChatExecutionChannelPresentation,
  ChatResolveUnconfirmedOutcome,
  ChatSubmissionGate,
  ChatSubmissionGateOptions,
  ChatSubmitState,
  ChatSuggestionApplyMode,
  ChatUnconfirmedResolution,
} from './types';

export function chatDestinationKey(destination: ChatDestination): string {
  return JSON.stringify([
    destination.draftId,
    destination.botId,
    destination.space.kind === 'project' ? destination.space.projectId : null,
    destination.conversationId ?? null,
  ]);
}

export function matchesConversation(
  ref: ChatConversationRef,
  destination: ChatDestination,
): boolean {
  return ref.botId === destination.botId &&
    ref.conversationId === destination.conversationId &&
    ref.projectId === (destination.space.kind === 'project' ? destination.space.projectId : undefined);
}

/**
 * F1 helper: Clears a draft ONLY when reconciliation confirmed `committed`
 * for the exact matching `draftRevision`, never wiping newer user edits.
 */
export function shouldClearDraftOnCommit(
  currentDraft: Pick<ChatDraft, 'revision'>,
  outcome: ChatResolveUnconfirmedOutcome,
): boolean {
  return outcome.applied &&
    outcome.clearDraft &&
    outcome.draftRevision !== undefined &&
    outcome.draftRevision === currentDraft.revision;
}

/** F5 helper: Returns true whenever the composer already contains non-empty draft text. */
export function needsSuggestionOverwriteConfirmation(draftText: string | undefined): boolean {
  return typeof draftText === 'string' && draftText.trim().length > 0;
}

/** F5 helper: Applies a quick suggestion non-destructively ('append') or via explicit confirmation ('replace'). */
export function applySuggestionToDraftText(
  currentText: string,
  suggestionText: string,
  mode: ChatSuggestionApplyMode,
): string {
  if (mode === 'replace' || !currentText.trim()) {
    return suggestionText;
  }
  const separator = currentText.endsWith('\n') ? '' : '\n';
  return `${currentText}${separator}${suggestionText}`;
}

/**
 * F6 helper: Separates configured model label from actual execution channel.
 * Offline stub runs are always labeled "离线模拟" and never disguised as executing the configured remote model.
 */
export function describeExecutionChannel(
  info: ChatExecutionChannelInfo,
  fallbackConfiguredLabel?: string,
): ChatExecutionChannelPresentation {
  const configuredLabel =
    info.configuredModelLabel?.trim() ||
    info.configuredModelId?.trim() ||
    fallbackConfiguredLabel?.trim() ||
    '未配置模型';

  switch (info.actualChannel) {
    case 'offline-stub': {
      const versionSuffix = info.actualModelVersion ? ` (${info.actualModelVersion})` : '';
      return {
        configuredLabel,
        actualChannel: info.actualChannel,
        channelBadge: '离线模拟',
        actualModelVersion: info.actualModelVersion,
        isSimulated: true,
        pickerLabel: '离线模拟',
        pickerAriaLabel: `配置模型 ${configuredLabel}，实际通道：离线模拟`,
        summaryText: `配置模型：${configuredLabel} · 实际执行通道：离线模拟${versionSuffix}（未调用真实模型）`,
      };
    }
    case 'byok':
      return {
        configuredLabel,
        actualChannel: info.actualChannel,
        channelBadge: '企业 BYOK',
        actualModelVersion: info.actualModelVersion,
        isSimulated: false,
        pickerLabel: configuredLabel,
        pickerAriaLabel: `配置模型 ${configuredLabel}，实际通道：企业 BYOK`,
        summaryText: `配置模型：${configuredLabel} · 实际执行通道：企业 BYOK`,
      };
    case 'n1x_vllm':
      return {
        configuredLabel,
        actualChannel: info.actualChannel,
        channelBadge: 'N1X 私有模型',
        actualModelVersion: info.actualModelVersion,
        isSimulated: false,
        pickerLabel: configuredLabel,
        pickerAriaLabel: `配置模型 ${configuredLabel}，实际通道：N1X 私有模型`,
        summaryText: `配置模型：${configuredLabel} · 实际执行通道：N1X 私有模型`,
      };
    case 'byos_internal_self_use':
      return {
        configuredLabel,
        actualChannel: info.actualChannel,
        channelBadge: '内部自用订阅',
        actualModelVersion: info.actualModelVersion,
        isSimulated: false,
        pickerLabel: configuredLabel,
        pickerAriaLabel: `配置模型 ${configuredLabel}，实际通道：内部自用订阅`,
        summaryText: `配置模型：${configuredLabel} · 实际执行通道：内部自用订阅`,
      };
    case 'unknown':
    default:
      return {
        configuredLabel,
        actualChannel: 'unknown',
        channelBadge: '通道待核实',
        actualModelVersion: info.actualModelVersion,
        isSimulated: false,
        pickerLabel: '通道待核实',
        pickerAriaLabel: `配置模型 ${configuredLabel}，实际通道：待核实`,
        summaryText: `配置模型：${configuredLabel} · 实际执行通道：待核实`,
      };
  }
}

const idle: ChatSubmitState = { status: 'idle' };
const unknownMessage = '发送结果待核实。原草稿已保留，请先检查原对话记录。';
const pendingReadbackMessage = '服务器仍在处理该请求，原草稿已保留并继续锁定，请稍后再检查。';
const unknownReadbackMessage = '暂未查到该请求的终态回执，原草稿已保留并继续锁定，请重新检查原对话记录。';
const rejectedReadbackMessage = '原对话中未找到这条消息，可以重试。';

function createOpaqueId(): string {
  const words = globalThis.crypto.getRandomValues(new Uint32Array(4));
  return Array.from(words, (word) => word.toString(16).padStart(8, '0')).join('');
}

function isResolutionObject(
  value: ChatDestination | ChatUnconfirmedResolution,
): value is ChatUnconfirmedResolution {
  return 'operationId' in value && 'state' in value;
}

export function createChatSubmissionGate(
  optionsOrFactory: (() => string) | ChatSubmissionGateOptions = createOpaqueId,
): ChatSubmissionGate {
  const options: ChatSubmissionGateOptions =
    typeof optionsOrFactory === 'function'
      ? { makeRequestId: optionsOrFactory }
      : optionsOrFactory;
  const makeRequestId = options.makeRequestId ?? createOpaqueId;
  const makeOperationId = options.makeOperationId;
  const onClearCommittedDraft = options.onClearCommittedDraft;

  const listeners = new Set<() => void>();
  const states = new Map<string, ChatSubmitState>();
  const destinationsByKey = new Map<string, ChatDestination>();

  function set(key: string, state: ChatSubmitState) {
    states.set(key, state);
    listeners.forEach((listener) => listener());
  }

  function applyResolution(
    key: string,
    destination: ChatDestination | undefined,
    previous: Extract<ChatSubmitState, { status: 'unconfirmed' }>,
    resolution: ChatUnconfirmedResolution,
  ): ChatResolveUnconfirmedOutcome {
    if (resolution.operationId !== previous.operationId) {
      return {
        applied: false,
        clearDraft: false,
        unlocked: false,
        destinationKey: key,
        draftRevision: previous.draftRevision,
        operationId: resolution.operationId,
        state: previous.status,
      };
    }

    if (resolution.state === 'committed') {
      set(key, {
        status: 'confirmed',
        draftRevision: previous.draftRevision,
        operationId: previous.operationId,
        ...(resolution.resourceId !== undefined ? { resourceId: resolution.resourceId } : {}),
        ...(resolution.revision !== undefined ? { revision: resolution.revision } : {}),
      });
      if (onClearCommittedDraft && destination) {
        onClearCommittedDraft({
          destination,
          destinationKey: key,
          operationId: previous.operationId,
          draftRevision: previous.draftRevision,
          ...(resolution.resourceId !== undefined ? { resourceId: resolution.resourceId } : {}),
          ...(resolution.revision !== undefined ? { revision: resolution.revision } : {}),
        });
      }
      return {
        applied: true,
        clearDraft: true,
        unlocked: true,
        destinationKey: key,
        draftRevision: previous.draftRevision,
        operationId: previous.operationId,
        ...(resolution.resourceId !== undefined ? { resourceId: resolution.resourceId } : {}),
        ...(resolution.revision !== undefined ? { revision: resolution.revision } : {}),
        state: 'confirmed',
      };
    }

    if (resolution.state === 'rejected') {
      set(key, {
        status: 'rejected',
        draftRevision: previous.draftRevision,
        operationId: previous.operationId,
        message: resolution.message ?? rejectedReadbackMessage,
      });
      return {
        applied: true,
        clearDraft: false,
        unlocked: true,
        destinationKey: key,
        draftRevision: previous.draftRevision,
        operationId: previous.operationId,
        state: 'rejected',
      };
    }

    // 'pending' or 'unknown': strictly keep locked in unconfirmed state (never auto-unlock).
    const keepMessage =
      resolution.message ??
      (resolution.state === 'pending' ? pendingReadbackMessage : unknownReadbackMessage);
    set(key, {
      status: 'unconfirmed',
      draftRevision: previous.draftRevision,
      operationId: previous.operationId,
      message: keepMessage,
    });
    return {
      applied: true,
      clearDraft: false,
      unlocked: false,
      destinationKey: key,
      draftRevision: previous.draftRevision,
      operationId: previous.operationId,
      state: 'unconfirmed',
    };
  }

  function resolveUnconfirmed(
    resolution: ChatUnconfirmedResolution,
  ): ChatResolveUnconfirmedOutcome;
  function resolveUnconfirmed(
    destination: ChatDestination,
    resolution: ChatUnconfirmedResolution,
  ): ChatResolveUnconfirmedOutcome;
  function resolveUnconfirmed(
    destination: ChatDestination,
    resolution: 'confirmed' | 'absent',
    message?: string,
  ): ChatResolveUnconfirmedOutcome;
  function resolveUnconfirmed(
    arg1: ChatDestination | ChatUnconfirmedResolution,
    arg2?: ChatUnconfirmedResolution | 'confirmed' | 'absent',
    arg3?: string,
  ): ChatResolveUnconfirmedOutcome {
    if (isResolutionObject(arg1)) {
      const resolution = arg1;
      for (const [key, state] of states.entries()) {
        if (state.status === 'unconfirmed' && state.operationId === resolution.operationId) {
          return applyResolution(key, destinationsByKey.get(key), state, resolution);
        }
      }
      return {
        applied: false,
        clearDraft: false,
        unlocked: false,
        operationId: resolution.operationId,
        state: 'idle',
      };
    }

    const destination = arg1;
    const key = chatDestinationKey(destination);
    const previous = states.get(key);
    if (previous?.status !== 'unconfirmed') {
      const opId =
        typeof arg2 === 'object' && arg2 !== null ? arg2.operationId : (previous && 'operationId' in previous ? previous.operationId : '');
      return {
        applied: false,
        clearDraft: false,
        unlocked: false,
        destinationKey: key,
        operationId: opId,
        state: previous?.status ?? 'idle',
      };
    }

    if (arg2 === 'confirmed' || arg2 === 'absent') {
      const mapped: ChatUnconfirmedResolution =
        arg2 === 'confirmed'
          ? { operationId: previous.operationId, state: 'committed' }
          : { operationId: previous.operationId, state: 'rejected', message: arg3 };
      return applyResolution(key, destination, previous, mapped);
    }

    if (arg2 && typeof arg2 === 'object') {
      return applyResolution(key, destination, previous, arg2);
    }

    return {
      applied: false,
      clearDraft: false,
      unlocked: false,
      destinationKey: key,
      draftRevision: previous.draftRevision,
      operationId: previous.operationId,
      state: previous.status,
    };
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot(destination) {
      return states.get(chatDestinationKey(destination)) ?? idle;
    },
    async submit(destination, draft, dispatch) {
      const key = chatDestinationKey(destination);
      const previous = states.get(key);
      const draftRevision = draft.revision;
      const text = draft.text.trim();
      if (
        !text || draft.attachments.some((item) => item.status !== 'ready') ||
        previous?.status === 'pending' || previous?.status === 'unconfirmed' ||
        (previous?.status === 'confirmed' && previous.draftRevision === draftRevision)
      ) return;

      const requestId = makeRequestId();
      const operationId = makeOperationId ? makeOperationId() : requestId;
      destinationsByKey.set(key, destination);
      set(key, { status: 'pending', draftRevision, operationId });

      try {
        const result = await dispatch({
          requestId,
          operationId,
          destination,
          draftRevision,
          text,
          attachments: [...draft.attachments],
          quotes: [...draft.quotes],
        });
        if (result.status !== 'confirmed') {
          if (result.status === 'unconfirmed') {
            set(key, {
              status: 'unconfirmed',
              draftRevision,
              operationId,
              message: result.message,
            });
          } else {
            set(key, {
              status: result.status,
              draftRevision,
              operationId,
              message: result.message,
            });
          }
          return;
        }
        const ref = result.userMessage;
        if (
          result.requestId !== requestId ||
          (result.operationId !== undefined && result.operationId !== operationId) ||
          !ref.messageId ||
          !ref.conversationId ||
          !matchesConversation(ref, {
            ...destination,
            conversationId: destination.conversationId ?? ref.conversationId,
          })
        ) {
          set(key, {
            status: 'unconfirmed',
            draftRevision,
            operationId,
            message: unknownMessage,
          });
          return;
        }
        set(key, {
          status: 'confirmed',
          draftRevision,
          operationId,
          resourceId: result.resourceId ?? ref.messageId,
          ...(result.revision !== undefined ? { revision: result.revision } : {}),
        });
      } catch {
        set(key, {
          status: 'unconfirmed',
          draftRevision,
          operationId,
          message: unknownMessage,
        });
      }
    },
    resolveUnconfirmed,
  };
}

/**
 * B-03 (WCAG 2.4.6): Ordinal accessible names for multi-turn conversation articles
 * (e.g. 首轮用户消息 / 第 2 轮用户消息 / 研究员首轮回复 / 研究员第 2 轮回复).
 */
export function messageAccessibleName(
  role: 'user' | 'assistant' | 'system',
  turnIndex: number,
  speaker: string,
): string {
  if (role === 'user') {
    return turnIndex === 1 ? '首轮用户消息' : `第 ${turnIndex} 轮用户消息`;
  }
  if (role === 'assistant') {
    return turnIndex === 1 ? `${speaker}首轮回复` : `${speaker}第 ${turnIndex} 轮回复`;
  }
  return speaker || '系统';
}
