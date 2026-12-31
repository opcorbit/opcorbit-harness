import { PLANE1, assertPlane1, systemClock, type AutomationPlane, type Clock } from '../types.js';
import { assertSafeObject, canonicalizeJsonValue, deepCloneAndFreeze, sha256Hex, timingSafeEqualFixedHex } from './crypto-utils.js';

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

export class DocOverwriteForbiddenError extends Error { readonly code = 'DOC_OVERWRITE_FORBIDDEN' as const; constructor(mode: unknown) { super(`Document write mode forbidden: ${String(mode)}`); this.name = 'DocOverwriteForbiddenError'; } }
export class DocSuggestValidationError extends Error { readonly code = 'DOC_SUGGEST_VALIDATION_ERROR' as const; constructor(message: string) { super(message); this.name = 'DocSuggestValidationError'; } }

const PROVIDERS = new Set<string>(['feishu_doc', 'feishu_bitable', 'wecom_doc', 'wecom_smartsheet']);
const ALLOWED_OPS = new Set<string>(['insert_after', 'replace_range', 'comment_only', 'bitable_field_suggest']);
const isPlainObj = (v: unknown): boolean => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const normalizeBlocks = (rawBlocks: readonly RawDomesticDocBlock[]): RawDomesticDocBlock[] => {
  const seen = new Set<string>(), out: RawDomesticDocBlock[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const b = i in rawBlocks ? rawBlocks[i] : undefined;
    if (!b || !isPlainObj(b) || typeof b.id !== 'string' || !b.id.trim() || typeof b.text !== 'string' || (b.kind !== undefined && typeof b.kind !== 'string') || seen.has(b.id)) throw new DocSuggestValidationError('Invalid or duplicate block');
    seen.add(b.id); out.push(b.kind !== undefined ? { id: b.id, text: b.text, kind: b.kind } : { id: b.id, text: b.text });
  }
  return out;
};
const computeSnapshotHash = (provider: DomesticDocProvider, docId: string, revisionId: string, title: string, blocks: readonly RawDomesticDocBlock[], metadata: Record<string, unknown>): string => sha256Hex(canonicalizeJsonValue({ provider, docId, revisionId, title, blocks, metadata }));
export function assertSuggestOnlyMode(mode: unknown): asserts mode is 'suggest_draft' { if (mode !== 'suggest_draft') throw new DocOverwriteForbiddenError(mode); }
export async function extractReadOnlySnapshot(source: ReadOnlyDocSource, docId: string, clock: Clock = systemClock): Promise<ReadOnlyDocumentSnapshot> {
  if (!PROVIDERS.has(source.provider) || typeof docId !== 'string' || !docId.trim()) throw new DocSuggestValidationError('Invalid provider or docId');
  const raw = await source.readDocument(docId);
  try { assertSafeObject(raw); } catch (e) { throw new DocSuggestValidationError(e instanceof Error ? e.message : 'Unsafe document'); }
  if (!isPlainObj(raw) || typeof raw.docId !== 'string' || raw.docId.trim() !== docId.trim() || typeof raw.revisionId !== 'string' || !raw.revisionId.trim() || typeof raw.title !== 'string' || !Array.isArray(raw.blocks)) throw new DocSuggestValidationError('Malformed domestic document');
  if (raw.metadata !== undefined && !isPlainObj(raw.metadata)) throw new DocSuggestValidationError('Snapshot metadata must be a plain object');
  const blocks = normalizeBlocks(raw.blocks), metadata = raw.metadata ?? {};
  let contentSha256: string;
  try { contentSha256 = computeSnapshotHash(source.provider, raw.docId, raw.revisionId, raw.title, blocks, metadata); } catch (e) { throw new DocSuggestValidationError(e instanceof Error ? e.message : 'Invalid document payload'); }
  return deepCloneAndFreeze({ plane: PLANE1, provider: source.provider, accessMode: 'read_only_extract' as const, provenance: 'untrusted_external' as const, trustLevel: 'data_only' as const, docId: raw.docId, revisionId: raw.revisionId, title: raw.title, blocks, metadata, extractedAtMs: clock.now(), contentSha256 });
}
export function createDocSuggestionDraft(input: CreateDocSuggestionDraftInput): DocSuggestionDraft {
  const s = input?.snapshot; assertPlane1(s?.plane, 'createDocSuggestionDraft');
  assertSuggestOnlyMode(input.mode === undefined ? 'suggest_draft' : input.mode);
  if (!isPlainObj(s) || s.accessMode !== 'read_only_extract' || s.provenance !== 'untrusted_external' || s.trustLevel !== 'data_only' || !PROVIDERS.has(s.provider) || typeof s.docId !== 'string' || !s.docId.trim() || typeof s.revisionId !== 'string' || !s.revisionId.trim() || typeof s.title !== 'string' || !Array.isArray(s.blocks) || !isPlainObj(s.metadata) || typeof s.contentSha256 !== 'string') throw new DocSuggestValidationError('Invalid snapshot');
  let blocks: RawDomesticDocBlock[], expectedHash: string;
  try { assertSafeObject(s); blocks = normalizeBlocks(s.blocks); expectedHash = computeSnapshotHash(s.provider, s.docId, s.revisionId, s.title, blocks, s.metadata); } catch (e) { throw new DocSuggestValidationError(e instanceof Error ? e.message : 'Invalid snapshot'); }
  if (!timingSafeEqualFixedHex(expectedHash, s.contentSha256, 64)) throw new DocSuggestValidationError('Snapshot contentSha256 mismatch');
  if (typeof input.createdBy !== 'string' || !input.createdBy.trim() || typeof input.rationale !== 'string' || !input.rationale.trim() || !Array.isArray(input.proposedEdits) || input.proposedEdits.length === 0) throw new DocSuggestValidationError('createdBy, rationale, and non-empty proposedEdits required');
  try { assertSafeObject(input.proposedEdits); } catch (e) { throw new DocSuggestValidationError(e instanceof Error ? e.message : 'Unsafe edits'); }
  const blockMap = new Map(blocks.map((b) => [b.id, b])), edits: DocSuggestionEdit[] = [];
  for (let i = 0; i < input.proposedEdits.length; i++) {
    const e = i in input.proposedEdits ? input.proposedEdits[i] : undefined;
    if (!e || !isPlainObj(e) || !ALLOWED_OPS.has(e.op)) throw new DocSuggestValidationError('Unsupported or malformed edit');
    const target = blockMap.get(e.targetId);
    if (!target || e.originalText !== target.text || typeof e.suggestedText !== 'string' || (e.fieldName !== undefined && (typeof e.fieldName !== 'string' || !e.fieldName.trim()))) throw new DocSuggestValidationError(`Invalid edit for ${String(e.targetId)}`);
    edits.push(e.fieldName !== undefined ? { op: e.op, targetId: e.targetId, originalText: e.originalText, suggestedText: e.suggestedText, fieldName: e.fieldName } : { op: e.op, targetId: e.targetId, originalText: e.originalText, suggestedText: e.suggestedText });
  }
  const draftSha256 = sha256Hex(canonicalizeJsonValue({ provider: s.provider, docId: s.docId, baseRevisionId: s.revisionId, baseContentSha256: s.contentSha256, createdBy: input.createdBy, rationale: input.rationale, proposedEdits: edits }));
  return deepCloneAndFreeze({ plane: PLANE1, provider: s.provider, docId: s.docId, mode: 'suggest_draft' as const, canOverwriteOriginal: false as const, requiresHumanReview: true as const, status: 'draft_pending_human_review' as const, baseRevisionId: s.revisionId, baseContentSha256: s.contentSha256, createdBy: input.createdBy, rationale: input.rationale, createdAtMs: (input.clock ?? systemClock).now(), proposedEdits: edits, draftSha256 });
}
