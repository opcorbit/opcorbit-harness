import { ChatWorkspace, type ChatMessageRef, type ChatWorkspaceProps } from '../index';

type BaseProps = Omit<ChatWorkspaceProps, 'branchCallbackMode' | 'onCreateBranch'>;

export function branchPropsTypecheck(
  props: BaseProps,
  byId: (messageId: string) => void,
  bySource: (source: ChatMessageRef, trigger: HTMLElement) => void,
) {
  const legacyProps: ChatWorkspaceProps = {
    ...props,
    onCreateBranch: (source, trigger) => bySource(source, trigger),
  };
  return (
    <>
      <ChatWorkspace {...props} onAskEvidence={(messageId) => byId(messageId)} onCreateBranch={byId} />
      <ChatWorkspace {...props} branchCallbackMode="message-id" onCreateBranch={(messageId) => byId(messageId)} />
      <ChatWorkspace {...props} onCreateBranch={(source, trigger) => bySource(source, trigger)} />
      <ChatWorkspace {...legacyProps} />
      <ChatWorkspace {...props} branchCallbackMode="source" onCreateBranch={(source) => byId(source.messageId)} />
    </>
  );
}
