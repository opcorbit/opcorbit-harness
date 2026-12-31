/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * OOH-WB1230-BE-B2 Pure Permission Intersection & Grant Non-Expansion Policy Engine.
 *
 * Invariants:
 * 1. Four-layer intersection: Subject Authorization ∩ Project Policy ∩ Bot Allowed Scope ∩ Action Confirmation.
 * 2. Deny ALWAYS wins (`deny` is the absorbing bottom element of the lattice `deny < confirm < allow`).
 * 3. Fail-closed: missing, null, undefined, or unrecognized permission modes always resolve to `deny`.
 * 4. `confirm` authorizes strictly the single confirmed action — never reused across actions.
 * 5. Toggling skills and structure-only bot copies NEVER expand grants (`addedGrantIds === []`).
 */

import type {
  Wb30ActorContext,
  Wb30Space,
  Wb30ToolAccessMode,
} from '../core/contracts.ts';

export const WB30_TOOL_ACCESS_MODES = Object.freeze([
  'allow',
  'confirm',
  'deny',
] as const satisfies readonly Wb30ToolAccessMode[]);

const TOOL_MODE_RANK: Readonly<Record<Wb30ToolAccessMode, number>> = Object.freeze({
  deny: 0,
  confirm: 1,
  allow: 2,
});

export const WB30_TOOL_MODE_LABELS: Readonly<Record<Wb30ToolAccessMode, string>> = Object.freeze({
  allow: '允许',
  confirm: '每次确认',
  deny: '禁止',
});

export type AccessDeniedLayer =
  | 'subject'
  | 'project_policy'
  | 'bot_scope'
  | 'confirmation';

export function isValidToolAccessMode(value: unknown): value is Wb30ToolAccessMode {
  return value === 'allow' || value === 'confirm' || value === 'deny';
}

/**
 * Fail-closed normalization: any missing or unrecognized value becomes `deny`.
 */
export function normalizeToolAccessMode(value: unknown): Wb30ToolAccessMode {
  if (value === 'allow' || value === 'confirm' || value === 'deny') {
    return value;
  }
  return 'deny';
}

export function isWriterRole(role: Wb30ActorContext['role']): boolean {
  return role === 'owner' || role === 'member';
}

export function sameWb30Space(a: Wb30Space, b: Wb30Space): boolean {
  if (a.kind === 'personal') {
    return b.kind === 'personal';
  }
  return b.kind === 'project' && a.projectId === b.projectId;
}

export function wb30SpaceKey(space: Wb30Space): string {
  return space.kind === 'personal' ? 'personal' : `project:${space.projectId}`;
}

export function defaultSpaceGrantId(space: Wb30Space): string {
  return `grant:space:${wb30SpaceKey(space)}`;
}

export function defaultToolGrantId(toolId: string): string {
  return `grant:tool:${toolId}`;
}

export function deduplicateWb30Spaces(spaces: readonly Wb30Space[]): readonly Wb30Space[] {
  const seen = new Set<string>();
  const unique: Wb30Space[] = [];
  for (const space of spaces) {
    const key = wb30SpaceKey(space);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(
        space.kind === 'personal'
          ? Object.freeze({ kind: 'personal' as const })
          : Object.freeze({ kind: 'project' as const, projectId: space.projectId }),
      );
    }
  }
  return Object.freeze(unique);
}

/**
 * Strict lattice intersection over an arbitrary list of permission layers.
 * - Empty input fails closed to `deny`.
 * - Any `deny`, `null`, `undefined`, or unrecognized input absorbs to `deny`.
 * - Otherwise any `confirm` resolves to `confirm`.
 * - Only all-`allow` resolves to `allow`.
 */
export function intersectToolAccessModes(
  modes: readonly (Wb30ToolAccessMode | null | undefined)[],
): Wb30ToolAccessMode {
  if (modes.length === 0) {
    return 'deny';
  }
  let result: Wb30ToolAccessMode = 'allow';
  for (const raw of modes) {
    const mode = normalizeToolAccessMode(raw);
    if (mode === 'deny') {
      return 'deny';
    }
    if (TOOL_MODE_RANK[mode] < TOOL_MODE_RANK[result]) {
      result = mode;
    }
  }
  return result;
}

/**
 * Returns the selectable tri-state modes at or below `ceiling`, in canonical UI order.
 */
export function allowedModesForCeiling(
  ceiling: Wb30ToolAccessMode,
): readonly Wb30ToolAccessMode[] {
  switch (ceiling) {
    case 'allow':
      return Object.freeze(['allow', 'confirm', 'deny'] as const);
    case 'confirm':
      return Object.freeze(['confirm', 'deny'] as const);
    case 'deny':
      return Object.freeze(['deny'] as const);
  }
}

export function modeExceedsCeiling(
  requested: Wb30ToolAccessMode,
  ceiling: Wb30ToolAccessMode,
): boolean {
  return TOOL_MODE_RANK[requested] > TOOL_MODE_RANK[ceiling];
}

export type IntersectionPolicyInput = Readonly<{
  actorRole: Wb30ActorContext['role'];
  requiresWriteRole: boolean;
  subjectToolMode: Wb30ToolAccessMode | null | undefined;
  projectPolicyMode: Wb30ToolAccessMode | null | undefined;
  botToolMode: Wb30ToolAccessMode | null | undefined;
  botCeilingMode?: Wb30ToolAccessMode | null | undefined;
}>;

export type IntersectionEvaluation = Readonly<{
  subjectMode: Wb30ToolAccessMode;
  projectPolicyMode: Wb30ToolAccessMode;
  botMode: Wb30ToolAccessMode;
  policyCeiling: Wb30ToolAccessMode;
  effectiveMode: Wb30ToolAccessMode;
  allowedModes: readonly Wb30ToolAccessMode[];
  deniedByLayers: readonly AccessDeniedLayer[];
}>;

/**
 * Computes the authoritative 3-layer pre-confirmation intersection:
 *   Subject Authorization ∩ Project Policy ∩ Bot Allowed Scope
 * while tracking every denying layer and the editable mode ceiling.
 */
export function computeEffectiveIntersection(
  input: IntersectionPolicyInput,
): IntersectionEvaluation {
  const subjectMode: Wb30ToolAccessMode =
    input.requiresWriteRole && !isWriterRole(input.actorRole)
      ? 'deny'
      : normalizeToolAccessMode(input.subjectToolMode);

  const projectPolicyMode = normalizeToolAccessMode(input.projectPolicyMode);
  const botCeiling =
    input.botCeilingMode === undefined
      ? 'allow'
      : normalizeToolAccessMode(input.botCeilingMode);
  const botMode = intersectToolAccessModes([input.botToolMode, botCeiling]);

  const policyCeiling = intersectToolAccessModes([
    subjectMode,
    projectPolicyMode,
    botCeiling,
  ]);
  const effectiveMode = intersectToolAccessModes([
    subjectMode,
    projectPolicyMode,
    botMode,
  ]);

  const deniedByLayers: AccessDeniedLayer[] = [];
  if (subjectMode === 'deny') {
    deniedByLayers.push('subject');
  }
  if (projectPolicyMode === 'deny') {
    deniedByLayers.push('project_policy');
  }
  if (botMode === 'deny') {
    deniedByLayers.push('bot_scope');
  }

  return Object.freeze({
    subjectMode,
    projectPolicyMode,
    botMode,
    policyCeiling,
    effectiveMode,
    allowedModes: allowedModesForCeiling(policyCeiling),
    deniedByLayers: Object.freeze(deniedByLayers),
  });
}

export type EffectiveGrantInput = Readonly<{
  baseGrantIds: readonly string[];
  authorizedLocations: readonly Wb30Space[];
  effectiveTools: readonly Readonly<{
    toolId: string;
    grantId: string;
    effectiveMode: Wb30ToolAccessMode;
  }>[];
  subjectGrantIds?: readonly string[] | null;
  projectGrantIds?: readonly string[] | null;
}>;

/**
 * Computes sorted, deduplicated effective grant IDs strictly bounded by
 * `baseGrantIds ∩ subjectGrantIds ∩ projectGrantIds` for active (non-deny) tools
 * and authorized locations. Skills NEVER appear here or expand grants.
 */
export function computeEffectiveGrantIds(
  input: EffectiveGrantInput,
): readonly string[] {
  const baseSet = new Set(input.baseGrantIds);
  const subjectSet =
    input.subjectGrantIds !== undefined && input.subjectGrantIds !== null
      ? new Set(input.subjectGrantIds)
      : null;
  const projectSet =
    input.projectGrantIds !== undefined && input.projectGrantIds !== null
      ? new Set(input.projectGrantIds)
      : null;

  const allowedByAllCeilings = (grantId: string): boolean => {
    if (!baseSet.has(grantId)) return false;
    if (subjectSet !== null && !subjectSet.has(grantId)) return false;
    if (projectSet !== null && !projectSet.has(grantId)) return false;
    return true;
  };

  const effective = new Set<string>();
  for (const loc of input.authorizedLocations) {
    const grantId = defaultSpaceGrantId(loc);
    if (allowedByAllCeilings(grantId)) {
      effective.add(grantId);
    }
  }
  for (const tool of input.effectiveTools) {
    if (tool.effectiveMode === 'deny') {
      continue;
    }
    if (allowedByAllCeilings(tool.grantId)) {
      effective.add(tool.grantId);
    }
  }

  return Object.freeze(
    Array.from(effective).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/**
 * Returns sorted grant IDs present in `afterGrantIds` that were not present in `beforeGrantIds`.
 */
export function computeAddedGrantIds(
  beforeGrantIds: readonly string[],
  afterGrantIds: readonly string[],
): readonly string[] {
  const before = new Set(beforeGrantIds);
  const added: string[] = [];
  for (const grantId of afterGrantIds) {
    if (!before.has(grantId)) {
      added.push(grantId);
    }
  }
  added.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.freeze(added);
}

export type AccessAuditSummaryInput = Readonly<{
  toolDiffs: readonly Readonly<{
    toolId: string;
    label: string;
    before: Wb30ToolAccessMode;
    after: Wb30ToolAccessMode;
  }>[];
  skillDiffs: readonly Readonly<{
    skillId: string;
    label: string;
    before: boolean;
    after: boolean;
  }>[];
  locationsChanged: boolean;
}>;

/**
 * Produces a concise, deterministic, metadata-only Chinese summary for audit readback
 * (e.g. `写入项目文件：每次确认 → 禁止`).
 */
export function formatAccessAuditSummary(input: AccessAuditSummaryInput): string {
  const parts: string[] = [];
  for (const diff of input.toolDiffs) {
    parts.push(
      `${diff.label}：${WB30_TOOL_MODE_LABELS[diff.before]} → ${WB30_TOOL_MODE_LABELS[diff.after]}`,
    );
  }
  for (const diff of input.skillDiffs) {
    parts.push(
      `${diff.label}：${diff.before ? '已启用' : '已停用'} → ${diff.after ? '已启用' : '已停用'}`,
    );
  }
  if (input.locationsChanged) {
    parts.push('更新可用位置范围');
  }
  return parts.length > 0 ? parts.join('；') : '权限配置核对无变更';
}
