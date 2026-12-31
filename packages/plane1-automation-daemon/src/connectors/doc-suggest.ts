import { PLANE1, assertPlane1, systemClock, type AutomationPlane, type Clock } from '../types.js';
import { assertSafeObject, canonicalizeJsonValue, deepCloneAndFreeze, sha256Hex } from './crypto-utils.js';

export type DomesticDocProvider = 'feishu_doc' | 'feishu_bitable' | 'wecom_doc' | 'wecom_smartsheet';
export type DocumentAccessMode = 'read_only_extract' | 'suggest_draft';
export type DocSuggestionOp = 'insert_after' | 'replace_range' | 'comment_only' | 'bitable_field_suggest';
export interface RawDomesticDocBlock { readonly id: string; readonly text: string; readonly kind?: string; }
export interface RawDomesticDocument { readonly docId: string; readonly revisionId: string; readonly title: string; readonly blocks: readonly RawDomesticDocBlock[]; readonly metadata?: Record<string, unknown>; }
export interface ReadOnlyDocSource { readonly provider: DomesticDocProvider; readDocument(docId: string): Promise<RawDomesticDocument> | RawDomesticDocument; }
export interface ReadOnlyDocumentSnapshot { readonly plane: AutomationPlane; readonly provider: DomesticDocProvider; readonly accessMode: 'read_only_extract'; readonly provenance: 'untrusted_external'; readonly trustLevel: 'data_only'; readonly docId: string; readonly revisionId: string; readonly title: string; readonly blocks: readonly RawDomesticDocBlock[]; readonly metadata: Record<string, unknown>; readonly extractedAtMs: number; readonly contentSha256: string; }
export interface DocSuggestionEdit { readonly op: DocSuggestionOp; readonly targetId: string; readonly originalText: string; readonly suggestedText: string; readonly fieldName?: string; }
export interface CreateDocSuggestionDraftInput { readonly snapshot: ReadOnlyDocumentSnapshot; readonly mode?: unknown; readonly createdBy: string; readonly rationale: string; readonly proposedEdits: readonly DocSuggestionEdit[]; readonly clock?: Clock; }
export interface DocSuggestionDraft { readonly plane: AutomationPlane; readonly provider: DomesticDocProvider; readonly docId: string; readonly mode: 'suggest_draft'; readonly canOverwriteOriginal: false; readonly requiresHumanReview: true; readonly status: 'draft_pending_human_review'; readonly baseRevisionId: string; readonly baseContentSha256: string; readonly createdBy: string; readonly rationale: string; readonly createdAtMs: number; readonly proposedEdits: readonly DocSuggestionEdit[]; readonly draftSha256: string; }

export class DocOverwriteForbiddenError extends Error { readonly code = 'DOC_OVERWRITE_FORBIDDEN' as const; constructor(mode: unknown) { super(`Document write mode forbidden: ${JSON.stringify(mode)}`); this.name = 'DocOverwriteForbiddenError'; } }
export class DocSuggestValidationError extends Error { readonly code = 'DOC_SUGGEST_VALIDATION_ERROR' as const; constructor(message: string) { super(message); this.name = 'DocSuggestValidationError'; } }

const PROVIDERS = new Set<string>(['feishu_doc', 'feishu_bitable', 'wecom_doc', 'wecom_smartsheet']);
const ALLOWED_OPS = new Set<string>(['insert_after', 'replace_range', 'comment_only', 'bitable_field_suggest']);

export function assertSuggestOnlyMode(mode: unknown): asserts mode is 'suggest_draft' {
  if (mode !== 'suggest_draft') throw new DocOverwriteForbiddenError(mode);
}

export async function extractReadOnlySnapshot(source: ReadOnlyDocSource, docId: string, clock: Clock = systemClock): Promise<ReadOnlyDocumentSnapshot> {
  if (!PROVIDERS.has(source.provider) || typeof docId !== 'string' || !docId.trim()) throw new DocSuggestValidationError('Invalid provider or docId');
  const raw = await source.readDocument(docId);
  try { assertSafeObject(raw); } catch (e) { throw new DocSuggestValidationError(e instanceof Error ? e.message : 'Unsafe document'); }
  if (!raw || typeof raw !== 'object' || typeof raw.docId !== 'string' || !raw.docId.trim() || typeof raw.revisionId !== 'string' || !raw.revisionId.trim() || typeof raw.title !== 'string' || !Array.isArray(raw.blocks)) throw new DocSuggestValidationError('Malformed domestic document');
  const seen = new Set<string>();
  const blocks = raw.blocks.map((b) => {
    if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !b.id.trim() || typeof b.text !== 'string' || seen.has(b.id)) throw new DocSuggestValidationError('Invalid or duplicate block');
    seen.add(b.id);
    return b.kind !== undefined ? { id: b.id, text: b.text, kind: b.kind } : { id: b.id, text: b.text };
  });
  const metadata = raw.metadata !== undefined ? raw.metadata : {};
  let contentSha256: string;
  try { contentSha256 = sha256Hex(canonicalizeJsonValue({ provider: source.provider, docId: raw.docId, revisionId: raw.revisionId, title: raw.title, blocks, metadata })); } catch (e) { throw new DocSuggestValidationError(e instanceof Error ? e.message : 'Invalid document payload'); }
  return deepCloneAndFreeze({ plane: PLANE1, provider: source.provider, accessMode: 'read_only_extract' as const, provenance: 'untrusted_external' as const, trustLevel: 'data_only' as const, docId: raw.docId, revisionId: raw.revisionId, title: raw.title, blocks, metadata, extractedAtMs: clock.now(), contentSha256 });
}

export function createDocSuggestionDraft(input: CreateDocSuggestionDraftInput): DocSuggestionDraft {
  assertPlane1(input.snapshot?.plane, 'createDocSuggestionDraft');
  assertSuggestOnlyMode(input.mode === undefined ? 'suggest_draft' : input.mode);
  if (!PROVIDERS.has(input.snapshot.provider) || !input.snapshot.docId?.trim() || !input.snapshot.revisionId?.trim() || !/^[0-9a-f]{64}$/i.test(input.snapshot.contentSha256) || !Array.isArray(input.snapshot.blocks)) throw new DocSuggestValidationError('Invalid snapshot');
  if (typeof input.createdBy !== 'string' || !input.createdBy.trim() || typeof input.rationale !== 'string' || !input.rationale.trim() || !Array.isArray(input.proposedEdits) || input.proposedEdits.length === 0) throw new DocSuggestValidationError('createdBy, rationale, and non-empty proposedEdits required');
  try { assertSafeObject(input.proposedEdits); } catch (e) { throw new DocSuggestValidationError(e instanceof Error ? e.message : 'Unsafe edits'); }
  const blockMap = new Map(input.snapshot.blocks.map((b) => [b.id, b]));
  const edits = input.proposedEdits.map((e) => {
    if (!ALLOWED_OPS.has(e.op)) throw new DocSuggestValidationError(`Unsupported op: ${String(e.op)}`);
    const target = blockMap.get(e.targetId);
    if (!target) throw new DocSuggestValidationError(`Target not found: ${e.targetId}`);
    if (e.originalText !== target.text) throw new DocSuggestValidationError(`Original text mismatch for ${e.targetId}`);
    if (typeof e.suggestedText !== 'string' || (e.fieldName !== undefined && (typeof e.fieldName !== 'string' || !e.fieldName.trim()))) throw new DocSuggestValidationError('Invalid edit fields');
    return e.fieldName !== undefined ? { op: e.op, targetId: e.targetId, originalText: e.originalText, suggestedText: e.suggestedText, fieldName: e.fieldName } : { op: e.op, targetId: e.targetId, originalText: e.originalText, suggestedText: e.suggestedText };
  });
  const draftSha256 = sha256Hex(canonicalizeJsonValue({ provider: input.snapshot.provider, docId: input.snapshot.docId, baseRevisionId: input.snapshot.revisionId, baseContentSha256: input.snapshot.contentSha256, createdBy: input.createdBy, rationale: input.rationale, proposedEdits: edits }));
  return deepCloneAndFreeze({ plane: PLANE1, provider: input.snapshot.provider, docId: input.snapshot.docId, mode: 'suggest_draft' as const, canOverwriteOriginal: false as const, requiresHumanReview: true as const, status: 'draft_pending_human_review' as const, baseRevisionId: input.snapshot.revisionId, baseContentSha256: input.snapshot.contentSha256, createdBy: input.createdBy, rationale: input.rationale, createdAtMs: (input.clock ?? systemClock).now(), proposedEdits: edits, draftSha256 });
}
