import type { ComposerAttachment } from '../../types';

export interface WorkspaceInputTarget {
  readonly worktreeId: string;
  readonly sessionId: string;
  readonly recipientId: string;
}

export interface WorkspaceInputSelection {
  readonly target: WorkspaceInputTarget;
  /** Advance on every target switch, including a switch back to the previous target. */
  readonly revision: number;
}

export interface WorkspaceImageReceipt {
  readonly target: WorkspaceInputTarget;
  readonly contentId: string;
  /** Unix time in milliseconds. */
  readonly expiresAt: number;
}

export interface WorkspaceImageReference extends WorkspaceImageReceipt {
  readonly kind: 'image';
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

const boundImage = Symbol('boundWorkspaceImage');

export interface BoundWorkspaceImage {
  readonly [boundImage]: (received: Uint8Array) => boolean;
  readonly source: Readonly<ComposerAttachment>;
  readonly reference: WorkspaceImageReference;
}

export interface WorkspaceInputDraft {
  readonly target: WorkspaceInputTarget;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly attachments: readonly BoundWorkspaceImage[];
}

export interface WorkspaceInputMessage {
  readonly target: WorkspaceInputTarget;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly attachments: readonly WorkspaceImageReference[];
}

export interface WorkspaceImageCapabilities {
  readonly mimeTypes: readonly string[];
  readonly maxBytes: number;
}

type ImageReadFailure = 'wrong-target' | 'attachment-expired' | 'attachment-unreadable';
type ImageFailure = ImageReadFailure | 'image-unsupported' | 'image-too-large' | 'attachment-content-mismatch';
type DeliveryRejection = ImageFailure | 'delivery-rejected';
type DraftFailure = DeliveryRejection | 'empty-draft' | 'preflight-failed' | 'delivery-unknown';

export type WorkspaceImageRead =
  | { readonly status: 'readable'; readonly receipt: WorkspaceImageReceipt; readonly content: Blob }
  | { readonly status: 'blocked'; readonly reason: ImageReadFailure };

export interface WorkspaceInputPorts {
  getSelection(): WorkspaceInputSelection | null;
  getImageCapabilities(target: WorkspaceInputTarget): WorkspaceImageCapabilities | null;
  /** Publish the original bytes into a store addressable by the given recipient. */
  storeImage(target: WorkspaceInputTarget, file: File): Promise<WorkspaceImageReceipt>;
  /** Read through the given recipient's access scope. A local preview is insufficient. */
  readImage(target: WorkspaceInputTarget, contentId: string): Promise<WorkspaceImageRead>;
  /** The receiver must validate target, capability and expiry again when consuming the references. */
  send(message: WorkspaceInputMessage): Promise<
    | { readonly status: 'accepted' }
    | { readonly status: 'rejected'; readonly reason: DeliveryRejection }
  >;
  now?(): number;
}

export type BindWorkspaceImageResult =
  | { readonly status: 'bound'; readonly attachment: BoundWorkspaceImage }
  | {
      readonly status: 'blocked';
      readonly reason: ImageFailure | 'preflight-failed';
      readonly source: Readonly<ComposerAttachment>;
    };

type BlockedWorkspaceInput<Draft extends WorkspaceInputDraft> = {
  readonly status: 'blocked';
  readonly reason: DraftFailure;
  readonly draft: Draft;
  readonly attachmentId?: string;
};

export type SubmitWorkspaceInputResult<Draft extends WorkspaceInputDraft> =
  | { readonly status: 'sent' }
  | BlockedWorkspaceInput<Draft>;

function sameTarget(left: WorkspaceInputTarget, right: WorkspaceInputTarget): boolean {
  return left.worktreeId === right.worktreeId
    && left.sessionId === right.sessionId
    && left.recipientId === right.recipientId;
}

function snapshotTarget({ worktreeId, sessionId, recipientId }: WorkspaceInputTarget): WorkspaceInputTarget {
  return Object.freeze({ worktreeId, sessionId, recipientId });
}

function validTarget(target: WorkspaceInputTarget): boolean {
  return [target.worktreeId, target.sessionId, target.recipientId].every((id) => id.trim().length > 0);
}

function checkReceipt(
  target: WorkspaceInputTarget,
  receipt: WorkspaceImageReceipt,
  now: number,
): ImageReadFailure | undefined {
  if (!sameTarget(target, receipt.target)) return 'wrong-target';
  if (typeof receipt.contentId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(receipt.contentId)
    || !Number.isFinite(receipt.expiresAt)) {
    return 'attachment-unreadable';
  }
  if (receipt.expiresAt <= now) return 'attachment-expired';
}

function checkImageCapability(
  capabilities: WorkspaceImageCapabilities | null,
  image: Pick<WorkspaceImageReference, 'mimeType' | 'sizeBytes'>,
): ImageFailure | undefined {
  if (!capabilities || !capabilities.mimeTypes.includes(image.mimeType)) return 'image-unsupported';
  if (!Number.isSafeInteger(image.sizeBytes) || image.sizeBytes <= 0) return 'attachment-unreadable';
  if (!Number.isSafeInteger(capabilities.maxBytes) || image.sizeBytes > capabilities.maxBytes) {
    return 'image-too-large';
  }
}

async function readImageBytes(content: Blob): Promise<Uint8Array> {
  if (typeof content.arrayBuffer === 'function') {
    return new Uint8Array(await content.arrayBuffer());
  }

  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('Image read did not return bytes'));
    };
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new Error('Image read aborted'));
    reader.readAsArrayBuffer(content);
  });
  return new Uint8Array(buffer);
}

export function createWorkspaceInputAdapter(ports: WorkspaceInputPorts) {
  function now(): number {
    const instant = ports.now?.() ?? Date.now();
    if (!Number.isFinite(instant)) throw new Error('Workspace input clock returned a non-finite timestamp');
    return instant;
  }

  function isCurrent(target: WorkspaceInputTarget, revision: number): boolean {
    const current = ports.getSelection();
    return current !== null && current.revision === revision && sameTarget(target, current.target);
  }

  async function bindImage(
    destination: WorkspaceInputTarget,
    source: Readonly<ComposerAttachment>,
  ): Promise<BindWorkspaceImageResult> {
    const blocked = (reason: ImageFailure | 'preflight-failed'): BindWorkspaceImageResult =>
      ({ status: 'blocked', reason, source });
    const target = snapshotTarget(destination);

    try {
      const selection = ports.getSelection();
      if (!validTarget(target) || !selection || !sameTarget(target, selection.target)) {
        return blocked('wrong-target');
      }
      const { revision } = selection;
      const { file, name, mimeType, sizeBytes } = source;
      if (!file || !mimeType.startsWith('image/') || file.type !== mimeType || file.size !== sizeBytes) {
        return blocked('attachment-unreadable');
      }
      const image = { name, mimeType, sizeBytes };
      const capability = checkImageCapability(ports.getImageCapabilities(target), image);
      if (capability) return blocked(capability);

      const original = (await readImageBytes(file)).slice();
      if (!isCurrent(target, revision)) return blocked('wrong-target');
      if (original.byteLength !== sizeBytes) return blocked('attachment-unreadable');
      const availableBeforeStore = checkImageCapability(ports.getImageCapabilities(target), image);
      if (availableBeforeStore) return blocked(availableBeforeStore);

      const receipt = await ports.storeImage(target, file);
      if (!isCurrent(target, revision)) return blocked('wrong-target');
      const failure = checkReceipt(target, receipt, now());
      if (failure) return blocked(failure);
      const currentCapability = checkImageCapability(ports.getImageCapabilities(target), image);
      if (currentCapability) return blocked(currentCapability);

      const reference = Object.freeze({
        ...image,
        kind: 'image' as const,
        target,
        contentId: receipt.contentId,
        expiresAt: receipt.expiresAt,
      });
      return {
        status: 'bound',
        attachment: Object.freeze({
          [boundImage]: (received: Uint8Array) => received.byteLength === original.byteLength
            && original.every((byte, index) => byte === received[index]),
          source,
          reference,
        }),
      };
    } catch {
      return blocked('preflight-failed');
    }
  }

  async function submit<Draft extends WorkspaceInputDraft>(
    draft: Draft,
  ): Promise<SubmitWorkspaceInputResult<Draft>> {
    const blocked = (reason: DraftFailure, attachmentId?: string): BlockedWorkspaceInput<Draft> =>
      ({ status: 'blocked', reason, draft, ...(attachmentId === undefined ? {} : { attachmentId }) });

    const target = snapshotTarget(draft.target);
    const { text } = draft;
    const mentions = [...draft.mentions];
    const pending = draft.attachments.map(({ source, reference, [boundImage]: matchesContent }) => ({
      id: source.id,
      matchesContent,
      reference: {
        kind: 'image' as const,
        target: snapshotTarget(reference.target),
        contentId: reference.contentId,
        expiresAt: reference.expiresAt,
        name: reference.name,
        mimeType: reference.mimeType,
        sizeBytes: reference.sizeBytes,
      },
    }));

    function preflight(): BlockedWorkspaceInput<Draft> | undefined {
      if (pending.length === 0) return;
      const capabilities = ports.getImageCapabilities(target);
      const checkedAt = now();
      for (const { id, reference, matchesContent } of pending) {
        if (typeof matchesContent !== 'function') return blocked('attachment-unreadable', id);
        const failure = checkReceipt(target, reference, checkedAt)
          ?? checkImageCapability(capabilities, reference);
        if (failure) return blocked(failure, id);
      }
    }

    try {
      const selection = ports.getSelection();
      if (!validTarget(target) || !selection || !sameTarget(target, selection.target)) {
        return blocked('wrong-target');
      }
      const { revision } = selection;
      if (!text.trim() && pending.length === 0) return blocked('empty-draft');
      const failure = preflight();
      if (failure) return failure;

      for (const { id, reference, matchesContent } of pending) {
        const read = await ports.readImage(target, reference.contentId);
        if (!isCurrent(target, revision)) return blocked('wrong-target');
        if (read.status === 'blocked') return blocked(read.reason, id);

        const expiredOrInvalid = checkReceipt(target, read.receipt, now());
        if (expiredOrInvalid) return blocked(expiredOrInvalid, id);
        if (read.receipt.contentId !== reference.contentId
          || read.receipt.expiresAt !== reference.expiresAt
          || read.content.type !== reference.mimeType
          || read.content.size !== reference.sizeBytes) {
          return blocked('attachment-unreadable', id);
        }

        const received = await readImageBytes(read.content);
        if (!isCurrent(target, revision)) return blocked('wrong-target');
        if (!matchesContent(received)) return blocked('attachment-content-mismatch', id);
      }

      const finalFailure = preflight();
      if (finalFailure) return finalFailure;
      if (!isCurrent(target, revision)) return blocked('wrong-target');
    } catch {
      return blocked('preflight-failed');
    }

    try {
      const result = await ports.send({
        target,
        text,
        mentions,
        attachments: pending.map(({ reference }) => reference),
      });
      return result.status === 'accepted' ? { status: 'sent' } : blocked(result.reason);
    } catch {
      return blocked('delivery-unknown');
    }
  }

  return { bindImage, submit };
}
