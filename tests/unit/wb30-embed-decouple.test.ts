/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Immutable PR-2a foundation guards (`E-DEC-01`, `E-DEC-02`, `E-DEC-03`).
 * Strictly ZERO runtime import of `UnifiedWorkbench.tsx` or `@opcorbit/plane1-*`
 * so root Vitest and CI run deterministically without desktop/Plane 1 aliases.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  PlatformCapabilitiesSchema,
  resolvePlatformCapabilities,
  type PlatformCapabilities,
} from '../../contracts/platform-capability';
import {
  DESKTOP_MACOS_CAPABILITIES,
  type WorkbenchPlatformCapabilities,
} from '../../app/cockpit/wb30/host-contract';
import {
  formatActorDisplayName,
  formatBotDisplayMeta,
  formatSpaceDisplayName,
} from '../../app/cockpit/wb30/display-hygiene';
import {
  getConversationRunIndicator,
  projectWorkbenchRuntime,
} from '../../app/cockpit/wb30/runtime-projection';
import type {
  GetDecisionSourceResult,
  GetRunResult,
  Plane1CockpitClientState,
  Wb30HomeDecisionItem,
  Wb30RunState,
} from '@opcorbit/plane1-cockpit-runtime/client-types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');

interface ParsedImportEdge {
  readonly fromRel: string;
  readonly specifier: string;
  readonly kind: 'static' | 'dynamic' | 'type';
}

const RESOLVE_SUFFIXES = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.js',
];

function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function getScriptKind(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function extractModuleImports(absFile: string): ParsedImportEdge[] {
  const rel = toPosix(path.relative(REPO_ROOT, absFile));
  const text = fs.readFileSync(absFile, 'utf8');
  const sf = ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true, getScriptKind(absFile));
  const edges: ParsedImportEdge[] = [];

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        (!clause?.name &&
          clause?.namedBindings !== undefined &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly));
      edges.push({
        fromRel: rel,
        specifier: node.moduleSpecifier.text,
        kind: isTypeOnly ? 'type' : 'static',
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      edges.push({
        fromRel: rel,
        specifier: node.moduleSpecifier.text,
        kind: node.isTypeOnly ? 'type' : 'static',
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      edges.push({
        fromRel: rel,
        specifier: node.argument.literal.text,
        kind: 'type',
      });
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg0 = node.arguments[0];
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (
        (isDynImport || isRequire) &&
        arg0 &&
        (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))
      ) {
        edges.push({ fromRel: rel, specifier: arg0.text, kind: 'dynamic' });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return edges;
}

function resolveLocalImport(fromAbs: string, specifier: string): string | null {
  let base: string | null = null;
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    base = path.resolve(path.dirname(fromAbs), specifier);
  } else if (specifier.startsWith('@features/')) {
    base = path.join(REPO_ROOT, 'features', specifier.slice('@features/'.length));
  } else if (specifier.startsWith('@contracts/')) {
    base = path.join(REPO_ROOT, 'contracts', specifier.slice('@contracts/'.length));
  } else if (specifier.startsWith('@fixtures/')) {
    base = path.join(REPO_ROOT, 'fixtures', specifier.slice('@fixtures/'.length));
  } else if (specifier.startsWith('@/')) {
    base = path.join(REPO_ROOT, 'src', specifier.slice('@/'.length));
  }
  if (!base) return null;
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function walkReachableProductionGraph(entryRel: string): {
  readonly visited: readonly string[];
  readonly edges: readonly ParsedImportEdge[];
} {
  const entryAbs = path.join(REPO_ROOT, entryRel);
  const visited = new Set<string>();
  const edges: ParsedImportEdge[] = [];
  const queue: string[] = [entryAbs];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const ext = path.extname(current);
    if (!['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) continue;

    for (const edge of extractModuleImports(current)) {
      edges.push(edge);
      // Do not walk into packages/plane1-* workspace packages (checked directly via specifier rules)
      if (edge.specifier.startsWith('@opcorbit/')) continue;
      const resolved = resolveLocalImport(current, edge.specifier);
      if (!resolved) continue;
      const relResolved = toPosix(path.relative(REPO_ROOT, resolved));
      if (relResolved.startsWith('packages/')) continue;
      if (!visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  return {
    visited: [...visited].map((p) => toPosix(path.relative(REPO_ROOT, p))).sort(),
    edges,
  };
}

function makeBaseState(
  overrides: Partial<
    Pick<
      Plane1CockpitClientState,
      'isTurnRunning' | 'activeRunId' | 'activeBotId' | 'activeSourceScope' | 'bots' | 'decisions'
    >
  > = {},
): Pick<
  Plane1CockpitClientState,
  'isTurnRunning' | 'activeRunId' | 'activeBotId' | 'activeSourceScope' | 'bots' | 'decisions'
> {
  return {
    isTurnRunning: false,
    activeRunId: null,
    activeBotId: null,
    activeSourceScope: null,
    bots: [
      { id: 'bot_cos', name: '幕僚长', status: 'idle', pendingNeedsYouCount: 0 },
      { id: 'bot_researcher', name: '研究员', status: 'idle', pendingNeedsYouCount: 0 },
    ],
    decisions: [],
    ...overrides,
  };
}

function makeRun(runId: string, convId: string, botId: string, state: Wb30RunState): GetRunResult {
  return {
    runId,
    requestId: `req-${runId}`,
    ref: {
      space: { kind: 'project', projectId: 'wb30-opcorbit' },
      botId,
      conversationId: convId,
      messageId: `msg-${runId}`,
      revision: 'rev-1',
    },
    revision: 'rev-1',
    state,
    steps: [{ id: 'step-1', title: '整理资料', status: state === 'running' ? 'running' : 'done' }],
    startedAt: '2026-12-31T08:00:00.000Z',
    endedAt: state === 'completed' ? '2026-12-31T08:01:00.000Z' : null,
    configuredModelId: 'gemini-4-neon',
    actualExecutionChannel: 'byos_internal_self_use',
    actualModelVersion: 'gemini-4-neon',
    usage: { state: 'pending', reason: 'running' },
    stopReceiptId: null,
  };
}

describe('E-DEC-01: UnifiedWorkbench dependency decoupling & URL sync / dead-code guards', () => {
  it('has 0 reachable static or dynamic imports of next/*, @fixtures/*, Workflow, StoryTools, apps/desktop/*, or @tauri-apps/*', () => {
    const graph = walkReachableProductionGraph('app/cockpit/UnifiedWorkbench.tsx');
    expect(graph.visited).toContain('app/cockpit/UnifiedWorkbench.tsx');
    expect(graph.visited).toContain('app/cockpit/stories/workflows.ts');
    expect(graph.visited).toContain('app/cockpit/wb30/host-contract.ts');

    const forbiddenPatterns: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
      { label: 'next/*', re: /^next(?:\/|$)/ },
      { label: '@fixtures/*', re: /^@fixtures(?:\/|$)|(?:^|\/)fixtures\// },
      { label: 'stories/Workflow', re: /(?:^|\/)stories\/Workflow(?:\.[cm]?[jt]sx?)?$/ },
      { label: 'stories/StoryTools', re: /(?:^|\/)stories\/StoryTools(?:\.[cm]?[jt]sx?)?$/ },
      { label: 'apps/desktop/*', re: /(?:^|\/)apps\/desktop(?:\/|$)/ },
      { label: '@tauri-apps/*', re: /^@tauri-apps(?:\/|$)/ },
    ];

    for (const rule of forbiddenPatterns) {
      const hits = graph.edges.filter((edge) => rule.re.test(edge.specifier));
      expect(hits, `Unexpected reachable ${rule.label} imports`).toEqual([]);
    }

    expect(graph.visited.some((p) => p.endsWith('stories/Workflow.tsx'))).toBe(false);
    expect(graph.visited.some((p) => p.endsWith('stories/StoryTools.tsx'))).toBe(false);
  });

  it('keeps CockpitClientHost injecting Workflow via storyOverlaySlot and removes showDone + guards all 3 URL sync sites in UnifiedWorkbench', () => {
    const hostSource = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/CockpitClientHost.tsx'), 'utf8');
    expect(hostSource).toMatch(/import\s*\{\s*Workflow\s*\}\s*from\s*['"]\.\/stories\/Workflow['"]/);
    expect(hostSource).toMatch(/storyOverlaySlot=\{[^}]*<Workflow\b/);

    const wbSource = fs.readFileSync(path.join(REPO_ROOT, 'app/cockpit/UnifiedWorkbench.tsx'), 'utf8');
    expect(wbSource).not.toMatch(/\bshowDone\b/);
    expect(wbSource).not.toMatch(/from\s+['"]\.\/stories\/Workflow['"]/);
    expect(wbSource).toMatch(/storyOverlaySlot\?\.\(/);
    expect(wbSource).toMatch(/const hasStoryOverlay = Boolean\(storyOverlaySlot\)/);
    expect(wbSource).toMatch(/hasStoryOverlay\s*\?\s*'部分接入 · 暂无可回读的项目晨报。可打开旧版独立演练。'\s*:\s*'暂无可回读的项目晨报。'/);

    // AST check: all 3 URL/Hash/History read-write sites are guarded by disableUrlSync + try/catch pushState
    const wbSf = ts.createSourceFile(
      path.join(REPO_ROOT, 'app/cockpit/UnifiedWorkbench.tsx'),
      wbSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const hasDisableUrlSyncGuard = (block: ts.Block): boolean =>
      block.statements.some((stmt) => {
        if (!ts.isIfStatement(stmt)) return false;
        const exprText = stmt.expression.getText(wbSf);
        return (
          exprText.includes('disableUrlSync') &&
          !/!\s*disableUrlSync\b/.test(exprText) &&
          stmt.thenStatement.getText(wbSf).includes('return')
        );
      });
    let guardedHashEffect = false;
    let guardedAddressFn = false;
    let guardedSearchPopstateEffect = false;
    const visitWb = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'useEffect' &&
        node.arguments[0] &&
        ts.isArrowFunction(node.arguments[0]) &&
        ts.isBlock(node.arguments[0].body)
      ) {
        const bodyText = node.arguments[0].body.getText(wbSf);
        if (bodyText.includes('location.hash') && bodyText.includes('hashchange')) {
          expect(hasDisableUrlSyncGuard(node.arguments[0].body)).toBe(true);
          guardedHashEffect = true;
        }
        if (bodyText.includes('location.search') && bodyText.includes('popstate')) {
          expect(hasDisableUrlSyncGuard(node.arguments[0].body)).toBe(true);
          guardedSearchPopstateEffect = true;
        }
      }
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'address' && node.body) {
        expect(hasDisableUrlSyncGuard(node.body)).toBe(true);
        const hasTryPushState = node.body.statements.some(
          (stmt) => ts.isTryStatement(stmt) && stmt.tryBlock.getText(wbSf).includes('history.pushState'),
        );
        expect(hasTryPushState).toBe(true);
        guardedAddressFn = true;
      }
      ts.forEachChild(node, visitWb);
    };
    visitWb(wbSf);
    expect(guardedHashEffect).toBe(true);
    expect(guardedAddressFn).toBe(true);
    expect(guardedSearchPopstateEffect).toBe(true);
  });

  it('keeps runtime-projection.ts strictly type-only for @opcorbit/plane1-* imports', () => {
    const edges = extractModuleImports(path.join(REPO_ROOT, 'app/cockpit/wb30/runtime-projection.ts'));
    const plane1RuntimeEdges = edges.filter(
      (edge) => edge.specifier.startsWith('@opcorbit/plane1-') && edge.kind !== 'type',
    );
    expect(plane1RuntimeEdges).toEqual([]);
  });
});

describe('E-DEC-02: Zero-zod host-contract structural parity with contracts/platform-capability.ts', () => {
  it('has 0 zod/@contracts imports and 0 platform sniffing identifiers in host-contract.ts', () => {
    const absPath = path.join(REPO_ROOT, 'app/cockpit/wb30/host-contract.ts');
    const edges = extractModuleImports(absPath);
    expect(edges.filter((e) => e.specifier === 'zod' || e.specifier.includes('contracts/'))).toEqual([]);
    const raw = fs.readFileSync(absPath, 'utf8');
    expect(raw).not.toMatch(/\bisMac\b|\b__TAURI__\b|\b__TAURI_INTERNALS__\b|navigator\.platform/);
  });

  it('is bidirectionally assignable with PlatformCapabilities and validates against PlatformCapabilitiesSchema', () => {
    const toContract = (caps: WorkbenchPlatformCapabilities): PlatformCapabilities => caps;
    const fromContract = (caps: PlatformCapabilities): WorkbenchPlatformCapabilities => caps;

    const macSatisfiesContract = DESKTOP_MACOS_CAPABILITIES satisfies PlatformCapabilities;
    const parsedMac = PlatformCapabilitiesSchema.parse(toContract(macSatisfiesContract));
    expect(parsedMac).toEqual(resolvePlatformCapabilities('macos'));

    const webFromContract = fromContract(resolvePlatformCapabilities('desktop_web'));
    expect(PlatformCapabilitiesSchema.parse(toContract(webFromContract))).toEqual(
      resolvePlatformCapabilities('desktop_web'),
    );
  });
});

describe('E-DEC-03: Pure display-hygiene & dual-enum runtime-projection (no botId broadcast)', () => {
  it('normalizes internal actor, space, and all 5 built-in bot templates while preserving custom English bots & routing keys', () => {
    expect(formatActorDisplayName('wb30-preview-owner', 'Zane')).toBe('Zane');
    expect(formatActorDisplayName('operator_local', 'Zane')).toBe('Zane');
    expect(formatActorDisplayName('owner_scope_42', 'Zane', 'owner_scope_42')).toBe('Zane');
    expect(formatActorDisplayName('Alice Chen', 'Zane', 'owner_scope_42')).toBe('Alice Chen');

    const buycnSpace = { kind: 'project', projectId: 'wb30-buycn' } as const;
    const opcorbitSpace = { kind: 'project', projectId: 'wb30-opcorbit' } as const;
    const defaultSpace = { kind: 'project', projectId: 'proj_default' } as const;
    const customSpace = { kind: 'project', projectId: 'Acme Workspace' } as const;

    expect(formatSpaceDisplayName({ kind: 'personal' })).toBe('个人空间');
    expect(formatSpaceDisplayName(buycnSpace)).toBe('BuyCN');
    expect(formatSpaceDisplayName(opcorbitSpace, 'wb30-opcorbit', 'wb30-opcorbit')).toBe('OpcOrbit');
    expect(formatSpaceDisplayName(defaultSpace)).toBe('默认项目');
    expect(formatSpaceDisplayName({ kind: 'project', projectId: 'proj_alpha' }, 'proj_alpha', '星辰交付')).toBe('星辰交付');
    expect(formatSpaceDisplayName(customSpace)).toBe('Acme Workspace');
    // Underlying routing keys remain untouched
    expect(buycnSpace.projectId).toBe('wb30-buycn');
    expect(opcorbitSpace.projectId).toBe('wb30-opcorbit');

    // All 5 built-in templates from server.ts (slug) & templates.ts (English description)
    expect(formatBotDisplayMeta('bot_cos', 'Chief of Staff Coordinator', 'cos')).toEqual({
      name: '幕僚长',
      responsibility: '统筹进度、重要决定与跨 Bot 协同',
    });
    expect(
      formatBotDisplayMeta(
        'bot_researcher',
        'Technical & Market Researcher',
        'Performs read-only evidence synthesis, specification audits, and cross-session retrieval with verifiable citations.',
      ),
    ).toEqual({
      name: '研究员',
      responsibility: '核查资料、整理依据与方案对比',
    });
    expect(formatBotDisplayMeta('bot_intake', 'Requirement Intake & Triage', 'intake').name).toBe('需求专员');
    expect(formatBotDisplayMeta('bot_engineer', 'Implementation & Verification Engineer', 'engineer').name).toBe('工程师');
    expect(formatBotDisplayMeta('bot_release', 'Release Gate & Audit Steward', 'release').name).toBe('发布专员');

    // Negative controls: custom English bot (including colliding with built-in template name) & user-renamed built-in bot must stay untouched
    expect(formatBotDisplayMeta('bot_custom_1', 'Acme Analyst', 'Tracks weekly SaaS pricing')).toEqual({
      name: 'Acme Analyst',
      responsibility: 'Tracks weekly SaaS pricing',
    });
    expect(formatBotDisplayMeta('bot_custom_99', 'Chief of Staff Coordinator', 'Tracks weekly SaaS pricing')).toEqual({
      name: 'Chief of Staff Coordinator',
      responsibility: 'Tracks weekly SaaS pricing',
    });
    expect(formatBotDisplayMeta('', 'Chief of Staff Coordinator', 'cos')).toEqual({
      name: '幕僚长',
      responsibility: '统筹进度、重要决定与跨 Bot 协同',
    });
    expect(formatBotDisplayMeta('bot_cos', '北美渠道总管', '专注北美大客户')).toEqual({
      name: '北美渠道总管',
      responsibility: '专注北美大客户',
    });
  });

  it('returns empty activeTasks and all idle indicators for idle/empty runtime state (0 fabricated tasks)', () => {
    const projection = projectWorkbenchRuntime({
      state: makeBaseState(),
      threads: [
        { conversationId: 'conv-1', botId: 'bot_cos', title: '每日站会' },
        { conversationId: 'conv-2', botId: 'bot_researcher', title: '竞品调研' },
      ],
      wb30Runs: {
        'run-done': makeRun('run-done', 'conv-1', 'bot_cos', 'completed'),
        'run-stopped': makeRun('run-stopped', 'conv-2', 'bot_researcher', 'stopped'),
      },
    });
    expect(projection.activeTasks).toEqual([]);
    expect(getConversationRunIndicator(projection, 'conv-1')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-2')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-unknown')).toBe('idle');
  });

  it('enforces dual-enum decision matching, forbids botId broadcasting, and preserves running > needs_decision > idle priority', () => {
    const legacyDecisions: Plane1CockpitClientState['decisions'] = [
      {
        id: 'dec-legacy-read',
        botId: 'bot_cos',
        botName: '幕僚长',
        title: '确认排期',
        summary: '待确认',
        mode: 'single',
        riskLevel: 'low',
        state: 'read',
        options: [],
        createdAt: '2026-12-31T08:00:00.000Z',
      },
      {
        id: 'dec-legacy-answer-pending',
        botId: 'bot_cos',
        botName: '幕僚长',
        title: '补充范围',
        summary: '待答复',
        mode: 'single',
        riskLevel: 'low',
        state: 'answer_pending',
        options: [],
        createdAt: '2026-12-31T08:00:00.000Z',
      },
      {
        id: 'dec-legacy-approved',
        botId: 'bot_cos',
        botName: '幕僚长',
        title: '已批准',
        summary: '完成',
        mode: 'single',
        riskLevel: 'low',
        state: 'approved_persisted',
        options: [],
        createdAt: '2026-12-31T08:00:00.000Z',
      },
      {
        id: 'dec-legacy-unbound',
        botId: 'bot_cos',
        botName: '幕僚长',
        title: '无会话绑定待决定',
        summary: '绝不可广播到同 bot 的其他会话',
        mode: 'single',
        riskLevel: 'low',
        state: 'read',
        options: [],
        createdAt: '2026-12-31T08:00:00.000Z',
      },
    ];

    const wb30HomeDecisions: Wb30HomeDecisionItem[] = [
      {
        decisionId: 'dec-home-needs-evidence',
        botId: 'bot_researcher',
        space: { kind: 'project', projectId: 'wb30-opcorbit' },
        decisionVersion: 1,
        revision: 'rev-1',
        policyEpoch: 1,
        title: '补充依据',
        summary: '需核验原表',
        state: 'needs_evidence',
        unread: true,
        deferred: false,
        hasVerifiedOriginalSource: true,
        updatedAt: '2026-12-31T08:05:00.000Z',
      },
      {
        decisionId: 'dec-home-resolved',
        botId: 'bot_researcher',
        space: { kind: 'project', projectId: 'wb30-opcorbit' },
        decisionVersion: 1,
        revision: 'rev-1',
        policyEpoch: 1,
        title: '已解决',
        summary: '已关闭',
        state: 'resolved',
        unread: false,
        deferred: false,
        hasVerifiedOriginalSource: true,
        updatedAt: '2026-12-31T08:05:00.000Z',
      },
      {
        decisionId: 'dec-home-unbound',
        botId: 'bot_researcher',
        space: { kind: 'project', projectId: 'wb30-opcorbit' },
        decisionVersion: 1,
        revision: 'rev-1',
        policyEpoch: 1,
        title: '无来源绑定待决定',
        summary: 'unavailable source must not broadcast',
        state: 'pending',
        unread: true,
        deferred: false,
        hasVerifiedOriginalSource: false,
        updatedAt: '2026-12-31T08:05:00.000Z',
      },
    ];

    const verifiedSources: Record<string, GetDecisionSourceResult> = {
      'dec-home-needs-evidence': {
        status: 'verified',
        decisionId: 'dec-home-needs-evidence',
        decisionVersion: 1,
        originalSource: {
          space: { kind: 'project', projectId: 'wb30-opcorbit' },
          botId: 'bot_researcher',
          conversationId: 'conv-res-evidence',
          messageId: 'msg-1',
          revision: 'rev-1',
        },
        authorId: 'wb30-preview-owner',
        createdAt: '2026-12-31T08:00:00.000Z',
        text: '请核对这组数据',
      },
      'dec-home-unbound': {
        status: 'unavailable',
        decisionId: 'dec-home-unbound',
        reason: 'source_unavailable',
      },
    };

    const projection = projectWorkbenchRuntime({
      state: makeBaseState({
        isTurnRunning: true,
        activeRunId: 'run-live-turn',
        activeBotId: 'bot_cos',
        activeSourceScope: {
          projectId: 'wb30-opcorbit',
          botId: 'bot_cos',
          conversationId: 'conv-cos-running',
        },
        bots: [
          { id: 'bot_cos', name: '幕僚长', status: 'running', pendingNeedsYouCount: 2 },
          { id: 'bot_researcher', name: '研究员', status: 'waiting_human', pendingNeedsYouCount: 1 },
          { id: 'bot_engineer', name: '工程师', status: 'waiting_human', pendingNeedsYouCount: 1 },
        ],
        decisions: legacyDecisions,
      }),
      threads: [
        { conversationId: 'conv-cos-running', botId: 'bot_cos', title: '运行且含待决定' },
        { conversationId: 'conv-cos-answer', botId: 'bot_cos', title: '仅待答复' },
        { conversationId: 'conv-cos-approved', botId: 'bot_cos', title: '已审批历史会话' },
        { conversationId: 'conv-cos-sibling', botId: 'bot_cos', title: '同 Bot 闲置历史会话' },
        { conversationId: 'conv-res-evidence', botId: 'bot_researcher', title: '需补依据会话' },
        { conversationId: 'conv-res-resolved', botId: 'bot_researcher', title: '已解决会话' },
        { conversationId: 'conv-res-sibling', botId: 'bot_researcher', title: '同 Bot 其他闲置会话' },
        { conversationId: 'conv-wb30-run', botId: 'bot_researcher', title: 'WB30 活跃执行' },
        { conversationId: 'conv-eng-idle', botId: 'bot_engineer', title: '工程师历史会话' },
      ],
      wb30Home: { decisions: wb30HomeDecisions },
      wb30Runs: {
        'run-wb30-active': makeRun('run-wb30-active', 'conv-wb30-run', 'bot_researcher', 'waiting_input'),
      },
      latestRunIdByConv: {
        'conv-wb30-run': 'run-wb30-active',
      },
      decisionConversationMap: {
        'dec-legacy-read': 'conv-cos-running',
        'dec-legacy-answer-pending': 'conv-cos-answer',
        'dec-legacy-approved': 'conv-cos-approved',
        'dec-home-resolved': 'conv-res-resolved',
      },
      wb30DecisionSources: verifiedSources,
    });

    // Priority: running > needs_decision > idle
    expect(getConversationRunIndicator(projection, 'conv-cos-running')).toBe('running');
    expect(getConversationRunIndicator(projection, 'conv-wb30-run')).toBe('running');
    expect(getConversationRunIndicator(projection, 'conv-cos-answer')).toBe('needs_decision');
    expect(getConversationRunIndicator(projection, 'conv-res-evidence')).toBe('needs_decision');

    // Non-pending decisions and unbound sibling conversations MUST remain idle (no botId broadcast)
    expect(getConversationRunIndicator(projection, 'conv-cos-approved')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-cos-sibling')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-res-resolved')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-res-sibling')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-eng-idle')).toBe('idle');

    // Real activeTasks derived from active wb30Runs + live turn + waiting_human bot (deduplicated per bot/run)
    expect(projection.activeTasks.map((t) => ({ id: t.id, status: t.status, conv: t.conversationId }))).toEqual([
      { id: 'run:run-wb30-active', status: 'waiting_input', conv: 'conv-wb30-run' },
      { id: 'run:run-live-turn', status: 'running', conv: 'conv-cos-running' },
      { id: 'bot:bot_engineer', status: 'waiting_human', conv: undefined },
    ]);
  });

  it('derives running indicator via latestRunIdByConv + activeRunId when activeSourceScope is null', () => {
    const projection = projectWorkbenchRuntime({
      state: makeBaseState({
        isTurnRunning: true,
        activeRunId: 'run-unscoped-live',
        activeBotId: 'bot_cos',
        activeSourceScope: null,
      }),
      threads: [{ conversationId: 'conv-mapped', botId: 'bot_cos', title: '映射活跃会话' }],
      latestRunIdByConv: { 'conv-mapped': 'run-unscoped-live' },
    });
    expect(getConversationRunIndicator(projection, 'conv-mapped')).toBe('running');
    expect(projection.activeTasks).toEqual([
      {
        id: 'run:run-unscoped-live',
        botId: 'bot_cos',
        botName: '幕僚长',
        conversationId: 'conv-mapped',
        runId: 'run-unscoped-live',
        title: '映射活跃会话',
        status: 'running',
        statusLabel: '运行中',
      },
    ]);
  });

  it('P1-01: never revives a terminal wb30Runs entry during stale isTurnRunning/activeRunId window', () => {
    const projection = projectWorkbenchRuntime({
      state: makeBaseState({
        isTurnRunning: true,
        activeRunId: 'run-done',
        activeBotId: 'bot_cos',
        activeSourceScope: {
          projectId: 'wb30-opcorbit',
          botId: 'bot_cos',
          conversationId: 'conv-1',
        },
      }),
      threads: [{ conversationId: 'conv-1', botId: 'bot_cos', title: '已完结对话' }],
      wb30Runs: { 'run-done': makeRun('run-done', 'conv-1', 'bot_cos', 'completed') },
      latestRunIdByConv: { 'conv-1': 'run-done' },
    });
    expect(getConversationRunIndicator(projection, 'conv-1')).toBe('idle');
    expect(projection.activeTasks.some((t) => t.id === 'run:run-done')).toBe(false);
    expect(projection.activeTasks).toEqual([]);
  });

  it('P1-02 / G-P1-02: reconciles same decisionId across state.decisions and wb30Home.decisions without leaking deferred or resolved items', () => {
    const projection = projectWorkbenchRuntime({
      state: makeBaseState({
        decisions: [
          {
            id: 'dec-deferred-overlap',
            botId: 'bot_cos',
            botName: '幕僚长',
            title: '暂缓决定',
            summary: 'legacy 保留 read，wb30Home 已 deferred',
            mode: 'single',
            riskLevel: 'low',
            state: 'read',
            options: [],
            createdAt: '2026-12-31T08:00:00.000Z',
          },
          {
            id: 'dec-stale-home-overlap',
            botId: 'bot_researcher',
            botName: '研究员',
            title: '已批准但 home 滞后',
            summary: 'legacy 已 approved_persisted，home 仍滞后 pending',
            mode: 'single',
            riskLevel: 'low',
            state: 'approved_persisted',
            options: [],
            createdAt: '2026-12-31T08:00:00.000Z',
          },
          {
            id: 'dec-still-pending-overlap',
            botId: 'bot_cos',
            botName: '幕僚长',
            title: '双源均待决定',
            summary: 'legacy read + home pending',
            mode: 'single',
            riskLevel: 'low',
            state: 'read',
            options: [],
            createdAt: '2026-12-31T08:00:00.000Z',
          },
        ],
      }),
      threads: [
        { conversationId: 'conv-deferred', botId: 'bot_cos', title: '已暂缓会话' },
        { conversationId: 'conv-approved-stale', botId: 'bot_researcher', title: '已批准滞后会话' },
        { conversationId: 'conv-still-pending', botId: 'bot_cos', title: '双源均待决定会话' },
      ],
      wb30Home: {
        decisions: [
          {
            decisionId: 'dec-deferred-overlap',
            botId: 'bot_cos',
            space: { kind: 'project', projectId: 'wb30-opcorbit' },
            decisionVersion: 1,
            revision: 'rev-2',
            policyEpoch: 1,
            title: '暂缓决定',
            summary: '已暂缓',
            state: 'pending',
            unread: false,
            deferred: true,
            hasVerifiedOriginalSource: true,
            updatedAt: '2026-12-31T08:10:00.000Z',
          },
          {
            decisionId: 'dec-stale-home-overlap',
            botId: 'bot_researcher',
            space: { kind: 'project', projectId: 'wb30-opcorbit' },
            decisionVersion: 1,
            revision: 'rev-1',
            policyEpoch: 1,
            title: '已批准但 home 滞后',
            summary: '滞后快照',
            state: 'pending',
            unread: true,
            deferred: false,
            hasVerifiedOriginalSource: true,
            updatedAt: '2026-12-31T08:05:00.000Z',
          },
          {
            decisionId: 'dec-still-pending-overlap',
            botId: 'bot_cos',
            space: { kind: 'project', projectId: 'wb30-opcorbit' },
            decisionVersion: 1,
            revision: 'rev-1',
            policyEpoch: 1,
            title: '双源均待决定',
            summary: '等待确认',
            state: 'pending',
            unread: true,
            deferred: false,
            hasVerifiedOriginalSource: true,
            updatedAt: '2026-12-31T08:05:00.000Z',
          },
        ],
      },
      decisionConversationMap: {
        'dec-deferred-overlap': 'conv-deferred',
        'dec-stale-home-overlap': 'conv-approved-stale',
        'dec-still-pending-overlap': 'conv-still-pending',
      },
    });
    expect(getConversationRunIndicator(projection, 'conv-deferred')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-approved-stale')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-still-pending')).toBe('needs_decision');
  });

  it('P1-03 / S2-01: strips blank IDs, deduplicates active tasks across duplicate wb30Runs/pre-SSE turns, and guards prototype keys', () => {
    const dupRun = makeRun('run-dup', 'conv-dup', 'bot_cos', 'running');
    const projection = projectWorkbenchRuntime({
      state: makeBaseState({
        isTurnRunning: true,
        activeRunId: null,
        activeBotId: 'bot_cos',
        activeSourceScope: null,
        bots: [
          { id: 'bot_cos', name: '幕僚长', status: 'running', pendingNeedsYouCount: 0 },
          { id: '   ', name: '空白幽灵', status: 'running', pendingNeedsYouCount: 0 },
        ],
      }),
      threads: [
        { conversationId: '', botId: 'bot_cos', title: '空会话' },
        { conversationId: '   ', botId: 'bot_cos', title: '空白会话' },
        { conversationId: 'conv-dup', botId: 'bot_cos', title: '正常去重会话' },
      ],
      wb30Runs: {
        'run-dup': dupRun,
        'alias-dup': dupRun,
        'run-blank-id': makeRun('   ', 'conv-dup', 'bot_cos', 'running'),
      },
      latestRunIdByConv: {
        '': 'run-dup',
        '   ': 'run-dup',
        ' conv-dup ': 'run-dup',
      },
    });

    expect(Object.keys(projection.indicatorByConversationId)).toEqual(['conv-dup']);
    expect(getConversationRunIndicator(projection, '')).toBe('idle');
    expect(getConversationRunIndicator(projection, '   ')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'toString')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'constructor')).toBe('idle');
    expect(getConversationRunIndicator(projection, 'conv-dup')).toBe('running');
    expect(projection.activeTasks).toHaveLength(1);
    expect(projection.activeTasks[0]?.id).toBe('run:run-dup');

    // Blank-only turn state must not synthesize a blank-title task
    const blankTurnProjection = projectWorkbenchRuntime({
      state: makeBaseState({
        isTurnRunning: true,
        activeRunId: '   ',
        activeBotId: '   ',
        activeSourceScope: { projectId: 'wb30-opcorbit', botId: '  ', conversationId: '  ' },
      }),
    });
    expect(blankTurnProjection.activeTasks).toEqual([]);
    expect(blankTurnProjection.indicatorByConversationId).toEqual({});
  });
});
