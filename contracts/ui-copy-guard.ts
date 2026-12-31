/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI Copy Guard Contract (Role I Exclusive · Pure Types & Pure Functions).
 * Anchored to Six-Platform Design Constitution v0.2 §3.3, Zane `e3677` approvals,
 * and Feature Center v0.3 copy hygiene rules.
 */

import { z } from 'zod';
import { INTERNAL_SELF_USE_NOTICE } from './identity';

export const UI_COPY_GUARD_VERSION = '2026.12.31-v1' as const;

export const PermissionSegmentModeSchema = z.enum(['allow', 'confirm', 'deny']);
export type PermissionSegmentMode = z.infer<typeof PermissionSegmentModeSchema>;

export const PermissionSegmentLabelZhSchema = z.enum(['允许', '确认', '禁用']);
export type PermissionSegmentLabelZh = z.infer<
  typeof PermissionSegmentLabelZhSchema
>;

export const AUTHORITATIVE_PERMISSION_LABELS: Readonly<
  Record<PermissionSegmentMode, PermissionSegmentLabelZh>
> = {
  allow: '允许',
  confirm: '确认',
  deny: '禁用',
} as const;

export const AUTHORITATIVE_CHINESE_ROLE_NAMES = [
  '幕僚长',
  '研究员',
  '需求专员',
  '工程师',
  '发布专员',
] as const;

export type AuthoritativeChineseRoleName =
  (typeof AUTHORITATIVE_CHINESE_ROLE_NAMES)[number];

export const AUTHORITATIVE_UI_LABELS = {
  applicableProjects: '适用项目',
  permission: '权限',
  permissionAllow: '允许',
  permissionConfirm: '确认',
  permissionDeny: '禁用',
  addSystem: '+ 添加系统',
  fifthNavigationSlot: '功能中心',
  verificationDetailsDisclosure: '核验详情',
  roleNames: AUTHORITATIVE_CHINESE_ROLE_NAMES,
} as const;

export type UiCopySurface =
  | 'main_card'
  | 'approval_drawer'
  | 'navigation'
  | 'verification_details';

export interface UiCopyViolation {
  readonly ruleId:
    | 'FORBIDDEN_ENGINEERING_JARGON'
    | 'BARE_SHA256_HASH_ON_PRIMARY_SURFACE'
    | 'RAW_JSON_OR_PROTOCOL_BANNER'
    | 'INVALID_PERMISSION_SEGMENT_LABEL';
  readonly matched: string;
  readonly message: string;
}

export interface UiCopyInspectionResult {
  readonly ok: boolean;
  readonly surface: UiCopySurface;
  readonly violations: readonly UiCopyViolation[];
}

/**
 * Mandatory compliance notices that MUST remain visible and MUST NEVER be falsely blocked
 * by UI copy hygiene checks (BYOS internal self-use mandate & honest demo-mode disclosure).
 */
export const MANDATORY_COMPLIANCE_NOTICES = [
  INTERNAL_SELF_USE_NOTICE,
  '演示模式',
  '本地离线模拟通道（0 真实模型调用）',
  '离线体验预览（零真实模型调用，零真实外发）',
  '仅限离线体验预览，零真实外发',
] as const;

export interface ForbiddenJargonRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly replacementHint: string;
}

export const FORBIDDEN_UI_JARGON_RULES: readonly ForbiddenJargonRule[] = [
  {
    id: 'jargon_project_scope_zh',
    pattern: /当前项目作用域|项目作用域/g,
    replacementHint: '请使用「适用项目」',
  },
  {
    id: 'jargon_project_scope_en',
    pattern: /\bProject\s+Scope\b/gi,
    replacementHint: '请使用「适用项目」',
  },
  {
    id: 'jargon_tool_policy_intersection',
    pattern: /工具级策略交集|工具级策略|策略[^\n。；]{0,10}取交集/g,
    replacementHint: '请使用「权限」',
  },
  {
    id: 'jargon_always_allow',
    pattern: /始终允许/g,
    replacementHint: '请使用三态短词「允许」',
  },
  {
    id: 'jargon_always_confirm',
    pattern: /每次确认/g,
    replacementHint: '请使用三态短词「确认」',
  },
  {
    id: 'jargon_import_mcp_bundle',
    pattern: /导入\s*MCP\s*Bundle|\bMCP\s+Bundle\b/gi,
    replacementHint: '请使用「+ 添加系统」',
  },
  {
    id: 'jargon_spec_directory',
    pattern: /规范目录/g,
    replacementHint: '请使用「+ 添加系统」',
  },
  {
    id: 'jargon_internal_admin_terms',
    pattern: /可用位置|权限版本|部分接入/g,
    replacementHint: '禁止在主界面暴露内部工程术语',
  },
] as const;

export const BARE_SHA256_HEX_PATTERN = /\b[0-9a-f]{64}\b/gi;

export const RAW_JSON_OR_PROTOCOL_PATTERNS: readonly RegExp[] = [
  /\b(?:canonicalPayloadSha256|permission_revision|permissionRevision|bindingDigest|mcpb_manifest_sha256|tools_manifest_sha256|issuerFingerprint|controlEpoch|policyEpoch|clientOperationId)\b/g,
  /\b(?:jsonrpc|p1tkt\.v2|opcorbit-card:\/\/|X-OpcOrbit-[A-Za-z-]+)\b/g,
  /\{\s*"[A-Za-z_][A-Za-z0-9_]*"\s*:/g,
] as const;

function stripExemptComplianceNotices(text: string): string {
  let sanitized = text;
  for (const notice of MANDATORY_COMPLIANCE_NOTICES) {
    sanitized = sanitized.split(notice).join(' ');
  }
  return sanitized;
}

/**
 * Validates exact permission tri-state segment labels (`允许` / `确认` / `禁用`).
 * Rejects legacy `'始终允许'`, `'每次确认'`, `'禁止'` as segment labels without
 * false-positiving on legitimate Chinese prose notices containing the word `禁止`.
 */
export function validatePermissionSegmentLabel(
  label: string,
): UiCopyInspectionResult {
  const trimmed = label.trim();
  const parsed = PermissionSegmentLabelZhSchema.safeParse(trimmed);
  if (parsed.success) {
    return { ok: true, surface: 'main_card', violations: [] };
  }
  return {
    ok: false,
    surface: 'main_card',
    violations: [
      {
        ruleId: 'INVALID_PERMISSION_SEGMENT_LABEL',
        matched: trimmed,
        message: `权限三态标签仅允许「允许 / 确认 / 禁用」，收到：「${trimmed}」`,
      },
    ],
  };
}

/**
 * Inspects rendered UI copy against Constitution v0.2 §3.3 hygiene redlines.
 * - Preserves mandatory compliance notices (BYOS internal self-use & demo-mode banners).
 * - Blocks engineering jargon across all primary surfaces.
 * - Blocks bare 64-hex digests and raw JSON/protocol identifiers on `main_card` and `approval_drawer`;
 *   64-hex verification fingerprints are permitted ONLY inside `verification_details`（「核验详情」）.
 */
export function inspectUiCopy(
  text: string,
  surface: UiCopySurface = 'main_card',
): UiCopyInspectionResult {
  const scrubbed = stripExemptComplianceNotices(text);
  const violations: UiCopyViolation[] = [];

  for (const rule of FORBIDDEN_UI_JARGON_RULES) {
    rule.pattern.lastIndex = 0;
    const match = rule.pattern.exec(scrubbed);
    if (match) {
      violations.push({
        ruleId: 'FORBIDDEN_ENGINEERING_JARGON',
        matched: match[0],
        message: `禁止工程黑话「${match[0]}」：${rule.replacementHint}`,
      });
    }
  }

  if (surface === 'main_card' || surface === 'approval_drawer') {
    BARE_SHA256_HEX_PATTERN.lastIndex = 0;
    const hashMatch = BARE_SHA256_HEX_PATTERN.exec(scrubbed);
    if (hashMatch) {
      violations.push({
        ruleId: 'BARE_SHA256_HASH_ON_PRIMARY_SURFACE',
        matched: hashMatch[0],
        message:
          '主卡片与审批抽屉禁止裸露 64 位十六进制哈希，请移至可展开「核验详情」区域',
      });
    }

    for (const pattern of RAW_JSON_OR_PROTOCOL_PATTERNS) {
      pattern.lastIndex = 0;
      const protoMatch = pattern.exec(scrubbed);
      if (protoMatch) {
        violations.push({
          ruleId: 'RAW_JSON_OR_PROTOCOL_BANNER',
          matched: protoMatch[0],
          message: `主卡片与审批抽屉禁止暴露原始 JSON 字段或协议标识：「${protoMatch[0]}」`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    surface,
    violations,
  };
}

export function containsMandatoryByosNotice(text: string): boolean {
  return text.includes(INTERNAL_SELF_USE_NOTICE);
}
