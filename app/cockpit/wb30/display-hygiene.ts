/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Display-copy normalization for WB1230 surfaces (never mutates underlying IDs or scopes).
 */
export type WorkbenchSpaceRef = { readonly kind: 'personal' } | { readonly kind: 'project'; readonly projectId: string };

type BuiltinBotTuple = readonly [
  id: string, slug: string, templateName: string, templateDescription: string, zhName: string, zhResponsibility: string,
];

const BUILTIN_BOTS: readonly BuiltinBotTuple[] = [
  ['bot_cos', 'cos', 'Chief of Staff Coordinator',
    'Coordinates multi-bot runs, tracks DAG dependencies, routes Needs-you decision cards, and enforces blind-review dossier locks.',
    '幕僚长', '统筹进度、重要决定与跨 Bot 协同'],
  ['bot_researcher', 'researcher', 'Technical & Market Researcher',
    'Performs read-only evidence synthesis, specification audits, and cross-session retrieval with verifiable citations.',
    '研究员', '核查资料、整理依据与方案对比'],
  ['bot_intake', 'intake', 'Requirement Intake & Triage',
    'Normalizes inbound requests, assigns structured task scopes, and filters duplicate notifications.',
    '需求专员', '整理需求反馈、拆解范围与分流任务'],
  ['bot_engineer', 'engineer', 'Implementation & Verification Engineer',
    'Implements isolated modules inside assigned worktree boundaries and produces deterministic typecheck and test evidence.',
    '工程师', '实现代码模块、隔离验证与交付测试'],
  ['bot_release', 'release', 'Release Gate & Audit Steward',
    'Runs compile-time Plane 1/2 isolation verification, blind-review digest validation, and release readiness checks.',
    '发布专员', '核验发布门禁、审计回执与上线检查'],
];

const BUILTIN_BY_ID = new Map(BUILTIN_BOTS.map((row) => [row[0], row]));
const BUILTIN_BY_NAME = new Map(BUILTIN_BOTS.map((row) => [row[2], row]));
// Web preview has a fixed owner. Embedded builds use the verified workspace scope.
declare const __WB30_WEB_PREVIEW__: boolean | undefined;
const INTERNAL_OWNER_IDS = new Set(['operator_local']);
if (typeof __WB30_WEB_PREVIEW__ === 'undefined' || __WB30_WEB_PREVIEW__) {
  INTERNAL_OWNER_IDS.add('wb30-preview-owner');
}
const KNOWN_PROJECTS: Readonly<Record<string, string>> = {
  'wb30-buycn': 'BuyCN',
  'wb30-opcorbit': 'OpcOrbit',
  proj_default: '默认项目',
};

export function formatActorDisplayName(authorId: string | null | undefined, ownerDisplayName: string, ownerScopeId?: string | null): string {
  const id = authorId?.trim() ?? '';
  if (!id) return '';
  const scopeId = ownerScopeId?.trim() ?? '';
  return INTERNAL_OWNER_IDS.has(id) || (scopeId.length > 0 && id === scopeId) ? ownerDisplayName.trim() || id : id;
}

export function formatSpaceDisplayName(space: WorkbenchSpaceRef, currentProjectId?: string | null, currentProjectLabel?: string | null): string {
  if (space.kind === 'personal') return '个人空间';
  const label = currentProjectLabel?.trim() ?? '';
  if (currentProjectId && space.projectId === currentProjectId && label && label !== space.projectId && !Object.hasOwn(KNOWN_PROJECTS, label)) {
    return label;
  }
  return Object.hasOwn(KNOWN_PROJECTS, space.projectId) ? KNOWN_PROJECTS[space.projectId]! : space.projectId;
}

export function formatBotDisplayMeta(
  botId: string,
  rawName?: string | null,
  rawResponsibility?: string | null,
): { readonly name: string; readonly responsibility: string } {
  const normalizedId = botId.trim();
  const nameText = rawName?.trim() ?? '';
  const respText = rawResponsibility?.trim() ?? '';
  const hit = normalizedId ? BUILTIN_BY_ID.get(normalizedId) : BUILTIN_BY_NAME.get(nameText);
  if (!hit) return { name: nameText || normalizedId, responsibility: respText };
  const [id, slug, tplName, tplDesc, zhName, zhResp] = hit;
  const useZhName = !nameText || nameText === id || nameText.toLowerCase() === slug || nameText === tplName;
  const useZhResp = !respText || respText === id || respText.toLowerCase() === slug || respText === tplName || respText === tplDesc;
  return { name: useZhName ? zhName : nameText, responsibility: useZhResp ? zhResp : respText };
}
