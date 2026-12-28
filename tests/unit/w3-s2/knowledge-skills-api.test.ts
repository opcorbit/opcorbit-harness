import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  GET as getCandidates,
  POST as postCandidates,
} from '../../../app/api/v1/knowledge/candidates/route';
import {
  GET as getCandidateById,
  PATCH as patchCandidateById,
} from '../../../app/api/v1/knowledge/candidates/[id]/route';
import {
  GET as getDiffs,
  POST as postDiffs,
} from '../../../app/api/v1/knowledge/diffs/route';
import {
  GET as getTemplates,
  POST as postTemplates,
} from '../../../app/api/v1/knowledge/templates/route';
import {
  GET as getTemplateById,
  PATCH as patchTemplateById,
} from '../../../app/api/v1/knowledge/templates/[id]/route';
import {
  GET as getSkills,
  POST as postSkills,
} from '../../../app/api/v1/skills/route';
import {
  GET as getSkillById,
  PATCH as patchSkillById,
} from '../../../app/api/v1/skills/[id]/route';
import { resetKnowledgeSkillsService } from '@/domain/agents/knowledge-skills';
import { resetTemplatesCollabService } from '@/domain/agents/templates-collab';
import { resetRuntimeState } from '@/http';
import { createSignedAuthHeaders } from '../../http/test-auth-helper';

let AUTH_A: Record<string, string> = {};
let AUTH_CROSS_PROJECT: Record<string, string> = {};

describe('Wave 3 Slot 2 · Authenticated /api/v1/{knowledge,skills}/** Routes & Quiet v4 Panel', () => {
  beforeEach(() => {
    resetRuntimeState();
    resetKnowledgeSkillsService();
    resetTemplatesCollabService();
    AUTH_A = createSignedAuthHeaders('approver_a', {
      'x-opcorbit-tenant': 'tenant_synth_001',
    });
    AUTH_CROSS_PROJECT = createSignedAuthHeaders('unauthorized_c', {
      'x-opcorbit-tenant': 'tenant_synth_001',
    });
  });

  // -------------------------------------------------------------------------
  // P0-1 Auth + Mandatory If-Match / Idempotency-Key + G05 Uniform 404
  // -------------------------------------------------------------------------
  it('enforces P0-1 signed cookie auth (401 clearClientCache=true) and rejects spoofed actor headers across all endpoints', async () => {
    const endpoints = [
      () => getCandidates(new Request('https://opcorbit.local/api/v1/knowledge/candidates')),
      () => getDiffs(new Request('https://opcorbit.local/api/v1/knowledge/diffs')),
      () => getTemplates(new Request('https://opcorbit.local/api/v1/knowledge/templates')),
      () =>
        getSkills(
          new Request('https://opcorbit.local/api/v1/skills', {
            headers: { 'x-opcorbit-actor': 'approver_a' },
          }),
        ),
    ];

    for (const invoke of endpoints) {
      const res = await invoke();
      expect(res.status).toBe(401);
      const body = (await res.json()) as {
        ok: false;
        code: string;
        clearClientCache: boolean;
      };
      expect(body.code).toBe('UNAUTHENTICATED_CLEAR_SCREEN');
      expect(body.clearClientCache).toBe(true);
    }
  });

  it('enforces mandatory Idempotency-Key (400), Idempotency replay/409 conflict, mandatory If-Match (412), and G05 byte-identical 404', async () => {
    // 1. Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const missingIdem = await postCandidates(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'stage_candidate',
          projectId: 'proj_synth_pilot_a',
          topicKey: 'quote_sla',
          title: '交付周期新口径',
          sourceRef: 'doc_sla_v1',
          proposedAnswer: '交付周期调整为 12 个工作日。',
        }),
      }),
    );
    expect(missingIdem.status).toBe(400);
    const missingIdemBody = (await missingIdem.json()) as { code: string };
    expect(missingIdemBody.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // 2. Missing If-Match -> 412 PRECONDITION_REQUIRED
    const missingIfMatch = await postCandidates(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_cand_missing_ifmatch',
        },
        body: JSON.stringify({
          action: 'stage_candidate',
          projectId: 'proj_synth_pilot_a',
          topicKey: 'quote_sla',
          title: '交付周期新口径',
          sourceRef: 'doc_sla_v1',
          proposedAnswer: '交付周期调整为 12 个工作日。',
        }),
      }),
    );
    expect(missingIfMatch.status).toBe(412);
    const missingIfMatchBody = (await missingIfMatch.json()) as { code: string };
    expect(missingIfMatchBody.code).toBe('PRECONDITION_REQUIRED');

    // 3. Stale If-Match -> 412 PRECONDITION_VERSION_MISMATCH
    const staleIfMatch = await postCandidates(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_cand_stale_ifmatch',
          'if-match': '"v99"',
        },
        body: JSON.stringify({
          action: 'stage_candidate',
          projectId: 'proj_synth_pilot_a',
          topicKey: 'quote_sla',
          title: '交付周期新口径',
          sourceRef: 'doc_sla_v1',
          proposedAnswer: '交付周期调整为 12 个工作日。',
        }),
      }),
    );
    expect(staleIfMatch.status).toBe(412);
    const staleBody = (await staleIfMatch.json()) as { code: string };
    expect(staleBody.code).toBe('PRECONDITION_VERSION_MISMATCH');

    // 4. Valid POST -> 201 + ETag, Replay -> 201 + X-Idempotency-Replayed: true, Altered params -> 409
    const validInit = {
      method: 'POST',
      headers: {
        ...AUTH_A,
        'idempotency-key': 'idem_cand_valid_001',
        'if-match': '"v1"',
      },
      body: JSON.stringify({
        action: 'stage_candidate',
        projectId: 'proj_synth_pilot_a',
        topicKey: 'quote_sla',
        title: '交付周期新口径',
        sourceRef: 'doc_sla_v1',
        proposedAnswer: '交付周期调整为 12 个工作日。',
      }),
    };
    const createdRes = await postCandidates(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates', validInit),
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get('etag')).toBe('"v1"');
    const createdBody = (await createdRes.json()) as {
      data: { candidate: { candidate: { candidateId: string } } };
    };
    const candidateId = createdBody.data.candidate.candidate.candidateId;

    const replayRes = await postCandidates(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates', validInit),
    );
    expect(replayRes.status).toBe(201);
    expect(replayRes.headers.get('x-idempotency-replayed')).toBe('true');

    const conflictRes = await postCandidates(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_cand_valid_001',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'stage_candidate',
          projectId: 'proj_synth_pilot_a',
          topicKey: 'quote_sla',
          title: '被篡改的标题',
          sourceRef: 'doc_sla_v1',
          proposedAnswer: '交付周期调整为 12 个工作日。',
        }),
      }),
    );
    expect(conflictRes.status).toBe(409);

    // 5. G05 Uniform 404: cross-project actor vs nonexistent ID return byte-identical body
    const unauthorizedRes = await getCandidateById(
      new Request(`https://opcorbit.local/api/v1/knowledge/candidates/${candidateId}`, {
        headers: AUTH_CROSS_PROJECT,
      }),
      { params: Promise.resolve({ id: candidateId }) },
    );
    const nonexistentRes = await getCandidateById(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates/cand_does_not_exist', {
        headers: AUTH_A,
      }),
      { params: Promise.resolve({ id: 'cand_does_not_exist' }) },
    );
    expect(unauthorizedRes.status).toBe(404);
    expect(nonexistentRes.status).toBe(404);
    expect(await unauthorizedRes.text()).toBe(await nonexistentRes.text());
  });

  // -------------------------------------------------------------------------
  // End-to-End API Coverage for US-119, US-145, US-120
  // -------------------------------------------------------------------------
  it('executes US-119/145 candidate staging, distillation, review, manual enable, and US-120 diff-only viewer via API', async () => {
    // Distill recurring experiences (US-145)
    const distillRes = await postCandidates(
      new Request('https://opcorbit.local/api/v1/knowledge/candidates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_distill_145',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'distill_experience_rule',
          projectId: 'proj_synth_pilot_a',
          topicKey: 'tax_rule_distill',
          ruleTitle: '报价含税复核规则',
          triggerCondition: '生成报价方案前',
          recommendedSteps: ['核对税率', '确认签字'],
          repeatedExperiences: [
            {
              experienceId: 'exp_api_01',
              sourceRef: 'opp_alpha_001',
              observation: '第一次漏标含税',
              occurredAt: '2026-12-20T09:00:00.000Z',
            },
            {
              experienceId: 'exp_api_02',
              sourceRef: 'opp_alpha_002',
              observation: '第二次税率不一致',
              occurredAt: '2026-12-25T09:00:00.000Z',
            },
          ],
        }),
      }),
    );
    expect(distillRes.status).toBe(201);
    const distillBody = (await distillRes.json()) as {
      data: {
        candidate: {
          version: number;
          skillEnabled: boolean;
          candidate: { candidateId: string; status: string; zone: string };
        };
      };
    };
    const cid = distillBody.data.candidate.candidate.candidateId;
    expect(distillBody.data.candidate.candidate.zone).toBe('candidate_only');
    expect(distillBody.data.candidate.skillEnabled).toBe(false);

    // Review -> approved_for_manual_enable (still skillEnabled=false)
    const reviewRes = await patchCandidateById(
      new Request(`https://opcorbit.local/api/v1/knowledge/candidates/${cid}`, {
        method: 'PATCH',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_rev_145',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'review',
          decision: 'approve_for_manual_enable',
          humanApprovalConfirmed: true,
          reviewNote: '复核通过',
        }),
      }),
      { params: Promise.resolve({ id: cid }) },
    );
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.headers.get('etag')).toBe('"v2"');

    // Manual enable with If-Match "v2" -> succeeds
    const enableRes = await patchCandidateById(
      new Request(`https://opcorbit.local/api/v1/knowledge/candidates/${cid}`, {
        method: 'PATCH',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_enable_145',
          'if-match': '"v2"',
        },
        body: JSON.stringify({
          action: 'manual_enable',
          explicitHumanEnableConfirmed: true,
        }),
      }),
      { params: Promise.resolve({ id: cid }) },
    );
    expect(enableRes.status).toBe(200);
    const enableBody = (await enableRes.json()) as {
      data: { candidate: { skillEnabled: boolean; version: number } };
    };
    expect(enableBody.data.candidate.skillEnabled).toBe(true);
    expect(enableBody.data.candidate.version).toBe(3);

    // US-120 Diff-only API
    const diffRes = await postDiffs(
      new Request('https://opcorbit.local/api/v1/knowledge/diffs', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_diff_120',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          projectId: 'proj_synth_pilot_a',
          monitorId: 'mon_api_01',
          sourceRef: 'policy_v2',
          beforeVersionLabel: 'v1',
          afterVersionLabel: 'v2',
          beforeSections: [
            { sectionKey: 'same', heading: '不变项', content: '维持原样' },
            { sectionKey: 'changed', heading: '变化项', content: '15 天发货' },
          ],
          afterSections: [
            { sectionKey: 'same', heading: '不变项', content: '维持原样' },
            { sectionKey: 'changed', heading: '变化项', content: '10 天发货' },
          ],
        }),
      }),
    );
    expect(diffRes.status).toBe(201);
    const diffBody = (await diffRes.json()) as {
      data: {
        diff: {
          changedOnlyCount: number;
          unchangedSectionCount: number;
          changes: Array<{ sectionKey: string }>;
        };
      };
    };
    expect(diffBody.data.diff.changedOnlyCount).toBe(1);
    expect(diffBody.data.diff.unchangedSectionCount).toBe(1);
    expect(diffBody.data.diff.changes[0]!.sectionKey).toBe('changed');
  });

  // -------------------------------------------------------------------------
  // End-to-End API Coverage for US-050, US-089, US-112
  // -------------------------------------------------------------------------
  it('executes US-050 outcome designation, US-089 scoped habit memory, and US-112 sanitized collab templates via /api/v1/knowledge/templates', async () => {
    // US-050 Create & Revise Outcome
    const outRes = await postTemplates(
      new Request('https://opcorbit.local/api/v1/knowledge/templates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_out_050',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'designate_outcome',
          projectId: 'proj_synth_pilot_a',
          sourceBotId: 'bot_synth_minutes_a',
          sourceKind: 'conversation',
          sourceId: 'conv_api_050',
          title: 'API 定版成果',
          summary: '独立于待跟进事项',
          resultBody: '完整结果内容',
        }),
      }),
    );
    expect(outRes.status).toBe(201);
    const outBody = (await outRes.json()) as {
      data: { outcome: { outcome: { outcomeId: string }; version: number } };
    };
    const outcomeId = outBody.data.outcome.outcome.outcomeId;

    const revOutRes = await patchTemplateById(
      new Request(`https://opcorbit.local/api/v1/knowledge/templates/${outcomeId}`, {
        method: 'PATCH',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_out_rev_050',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'revise_outcome',
          summary: '修订后摘要 v2',
          changeNote: '补充审定意见',
        }),
      }),
      { params: Promise.resolve({ id: outcomeId }) },
    );
    expect(revOutRes.status).toBe(200);
    expect(revOutRes.headers.get('etag')).toBe('"v2"');

    // US-089 Scoped Habit Memory + query resolution by botId & opportunityId
    const habRes = await postTemplates(
      new Request('https://opcorbit.local/api/v1/knowledge/templates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_hab_089',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'create_habit_memory',
          projectId: 'proj_synth_pilot_a',
          scopeKind: 'opportunity_only',
          scopeId: 'opp_alpha_001',
          title: '商机甲专属习惯',
          habitInstructions: '结论放首段',
          authorizedBotIds: ['bot_synth_opp03_a'],
        }),
      }),
    );
    expect(habRes.status).toBe(201);

    const resolvedAuthorized = await getTemplates(
      new Request(
        'https://opcorbit.local/api/v1/knowledge/templates?projectId=proj_synth_pilot_a&botId=bot_synth_opp03_a&opportunityId=opp_alpha_001',
        { headers: AUTH_A },
      ),
    );
    const resolvedAuthBody = (await resolvedAuthorized.json()) as {
      data: { habitMemories: Array<{ title: string }> };
    };
    expect(
      resolvedAuthBody.data.habitMemories.some(
        (m) => m.title === '商机甲专属习惯',
      ),
    ).toBe(true);

    // Query with DIFFERENT opportunityId => zero leak
    const resolvedOtherOpp = await getTemplates(
      new Request(
        'https://opcorbit.local/api/v1/knowledge/templates?projectId=proj_synth_pilot_a&botId=bot_synth_opp03_a&opportunityId=opp_beta_999',
        { headers: AUTH_A },
      ),
    );
    const resolvedOtherOppBody = (await resolvedOtherOpp.json()) as {
      data: { habitMemories: Array<{ title: string }> };
    };
    expect(
      resolvedOtherOppBody.data.habitMemories.some(
        (m) => m.title === '商机甲专属习惯',
      ),
    ).toBe(false);

    // US-112 Save Collaboration Template + Prepare Manual Launch
    const tplRes = await postTemplates(
      new Request('https://opcorbit.local/api/v1/knowledge/templates', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_tpl_112',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'save_collab_template',
          projectId: 'proj_synth_pilot_a',
          name: '标准双步协作顺序',
          description: '先核查后草拟',
          steps: [
            {
              stepKey: 's1',
              title: '查证',
              roleLabel: '查证助手',
              instructionTemplate: '核对证据',
              expectedOutputFormat: '清单',
            },
          ],
          sourceGrantIds: ['grt_leak_01'],
          sourceHistoryTurnIds: ['turn_leak_01'],
          sourceCredentialRefs: ['cred_leak_01'],
        }),
      }),
    );
    expect(tplRes.status).toBe(201);
    const tplBody = (await tplRes.json()) as {
      data: {
        collabTemplate: {
          templateId: string;
          autoStartAllowed: false;
          sanitizationReport: {
            retainedGrantIds: unknown[];
            retainedHistoryTurnIds: unknown[];
            retainedCredentialRefs: unknown[];
          };
        };
      };
    };
    expect(tplBody.data.collabTemplate.autoStartAllowed).toBe(false);
    expect(tplBody.data.collabTemplate.sanitizationReport.retainedGrantIds).toEqual([]);
    expect(tplBody.data.collabTemplate.sanitizationReport.retainedHistoryTurnIds).toEqual([]);
    expect(tplBody.data.collabTemplate.sanitizationReport.retainedCredentialRefs).toEqual([]);

    const getTpl = await getTemplateById(
      new Request(
        `https://opcorbit.local/api/v1/knowledge/templates/${tplBody.data.collabTemplate.templateId}`,
        { headers: AUTH_A },
      ),
      { params: Promise.resolve({ id: tplBody.data.collabTemplate.templateId }) },
    );
    expect(getTpl.status).toBe(200);
  });

  // -------------------------------------------------------------------------
  // End-to-End API Coverage for US-121 & US-135
  // -------------------------------------------------------------------------
  it('executes US-121 multi-skill comparison/selection and US-135 cross-tool gap blocking via /api/v1/skills/**', async () => {
    const listRes = await getSkills(
      new Request('https://opcorbit.local/api/v1/skills', { headers: AUTH_A }),
    );
    expect(listRes.status).toBe(200);

    // US-121 Compare skills
    const cmpRes = await postSkills(
      new Request('https://opcorbit.local/api/v1/skills', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_cmp_121',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'compare_skills',
          projectId: 'proj_synth_pilot_a',
          needSummary: '核对报价单冲突与签字缺口',
          requiredTaskTags: ['quote_check', 'conflict_audit', 'signoff_verify'],
          availableTools: ['opportunity.verify', 'evidence.read'],
          grantedPermissions: ['evidence:read_only', 'opportunity:verify'],
          availableCapabilities: ['structured_json', 'read_only_sql'],
        }),
      }),
    );
    expect(cmpRes.status).toBe(201);
    const cmpBody = (await cmpRes.json()) as {
      data: {
        comparison: {
          comparisonId: string;
          recommendedSkillId: string;
        };
      };
    };
    expect(cmpBody.data.comparison.recommendedSkillId).toBe(
      'skl_synth_quote_verify',
    );

    // US-135 Check capability gaps before switching to tool_private_n1x -> blockingSwitch=true
    const gapRes = await postSkills(
      new Request('https://opcorbit.local/api/v1/skills', {
        method: 'POST',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_gap_135',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'check_capability_gaps',
          projectId: 'proj_synth_pilot_a',
          skillId: 'skl_synth_quote_verify',
          targetToolId: 'tool_private_n1x',
        }),
      }),
    );
    expect(gapRes.status).toBe(200);
    const gapBody = (await gapRes.json()) as {
      data: {
        gapReport: {
          switchReady: boolean;
          blockingSwitch: boolean;
          missingTools: Array<{ key: string }>;
          missingPermissions: Array<{ key: string }>;
        };
      };
    };
    expect(gapBody.data.gapReport.switchReady).toBe(false);
    expect(gapBody.data.gapReport.blockingSwitch).toBe(true);
    expect(gapBody.data.gapReport.missingTools.map((m) => m.key)).toContain(
      'opportunity.verify',
    );
    expect(gapBody.data.gapReport.missingPermissions.map((m) => m.key)).toContain(
      'opportunity:verify',
    );

    // Attempting unsafe switch via PATCH /api/v1/skills/[id] -> 409 blocked!
    const blockedSwitchRes = await patchSkillById(
      new Request('https://opcorbit.local/api/v1/skills/skl_synth_quote_verify', {
        method: 'PATCH',
        headers: {
          ...AUTH_A,
          'idempotency-key': 'idem_switch_blocked_135',
          'if-match': '"v1"',
        },
        body: JSON.stringify({
          action: 'attempt_tool_switch',
          targetToolId: 'tool_private_n1x',
        }),
      }),
      { params: Promise.resolve({ id: 'skl_synth_quote_verify' }) },
    );
    expect(blockedSwitchRes.status).toBe(409);

    // Cross-project actor GET skill -> G05 Uniform 404
    const hiddenSkillRes = await getSkillById(
      new Request('https://opcorbit.local/api/v1/skills/skl_synth_quote_verify', {
        headers: AUTH_CROSS_PROJECT,
      }),
      { params: Promise.resolve({ id: 'skl_synth_quote_verify' }) },
    );
    expect(hiddenSkillRes.status).toBe(404);
    expect(await hiddenSkillRes.text()).toBe(
      '{"code":"NOT_FOUND","message":"Resource not found"}',
    );
  });

  // -------------------------------------------------------------------------
  // Quiet v4 Panel Zero Internal Slot Code Verification
  // -------------------------------------------------------------------------
  it('verifies KnowledgeSkillsPanel.tsx contains zero internal slot codes or US IDs in UI copy', () => {
    const panelPath = path.resolve(
      process.cwd(),
      'features/administration/KnowledgeSkillsPanel.tsx',
    );
    const source = fs.readFileSync(panelPath, 'utf8');
    expect(source).toContain('export function KnowledgeSkillsPanel');
    expect(source).not.toMatch(/\bW3-S2\b/i);
    expect(source).not.toMatch(/\bUS-\d{3}\b/);
    expect(source).not.toMatch(/\bP0-1\b/);
    expect(source).not.toMatch(/\bG05\b/);
    expect(source).not.toMatch(/\bC01\b/);
  });
});
