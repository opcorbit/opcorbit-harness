import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ResearchCitationRecordSchema } from '@contracts/extended-w3';
import {
  evaluateUrlAuthorization,
  getResearchP11Engine,
  resetResearchP11Engine,
  type ResearchFetchedDocument,
} from '@/domain/conversations/research-p11';

const TENANT = 'tenant_synth_001';
const PROJECT = 'proj_synth_pilot_a';
const ACTOR = 'single_sme_owner';
const NOW = '2026-12-28T02:00:00.000Z';

describe('US-075 (P11) Structured Citation Research Engine', () => {
  beforeEach(() => {
    resetResearchP11Engine();
  });

  it('HARD-BLOCKS unauthorized domains, spoofed suffix domains, SSRF private hosts, and non-HTTP protocols with ZERO outbound requests', async () => {
    const engine = getResearchP11Engine();
    engine.setAllowlistPolicy({
      tenantId: TENANT,
      projectId: PROJECT,
      allowedDomains: ['docs.opcorbit.cn', 'standards.example.org'],
      controlledOnlineFetchApproved: true,
      now: NOW,
    });

    const spyFetcher = vi.fn(
      async (url: string): Promise<ResearchFetchedDocument> => ({
        url,
        title: 'Should Never Be Called For Unauthorized URLs',
        bodyText: 'Allowed body content.',
        evidenceDate: '2026-12-20',
      }),
    );

    const unauthorizedUrls = [
      'https://unapproved.example.invalid/secret-report',
      'https://evil-docs.opcorbit.cn/spoofed', // suffix spoof must NOT match docs.opcorbit.cn
      'http://127.0.0.1:8080/internal-admin', // loopback SSRF
      'http://169.254.169.254/latest/meta-data/', // cloud metadata SSRF
      'http://localhost:3000/api/v1/health', // localhost SSRF
      'http://10.0.0.5/private', // RFC1918 SSRF
      'file:///etc/passwd', // non-HTTP protocol
      'javascript:alert(1)', // script protocol
      'https://user:pass@docs.opcorbit.cn/creds', // embedded credentials
    ];

    const { result } = await engine.executeResearch({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      query: '调研竞品合规要求与定价结构',
      candidateUrls: unauthorizedUrls,
      fetcher: spyFetcher,
      now: NOW,
    });

    // ZERO outbound requests to ANY non-allowlisted / forbidden URL!
    expect(spyFetcher).toHaveBeenCalledTimes(0);
    expect(result.audit.totalOutboundRequests).toBe(0);
    expect(result.audit.unauthorizedOutboundRequests).toBe(0);
    expect(result.audit.blockedUnauthorizedCount).toBe(unauthorizedUrls.length);
    expect(result.sources).toHaveLength(0);
    expect(result.citations).toHaveLength(0);
    expect(result.failedFetches).toHaveLength(unauthorizedUrls.length);

    for (const failed of result.failedFetches) {
      expect(failed.urlAuthorized).toBe(false);
      expect(failed.networkRequestsMade).toBe(0);
      if (failed.citationRecord) {
        const parsed = ResearchCitationRecordSchema.safeParse(failed.citationRecord);
        expect(parsed.success).toBe(true);
        expect(failed.citationRecord.status).toBe('blocked_unauthorized_url');
        expect(failed.citationRecord.networkRequestsMade).toBe(0);
      }
    }
  });

  it('fetches ONLY allowlisted URLs, returns structured sources, citations, counterEvidence, facts/judgments, divergences, unknowns & failedFetches', async () => {
    const engine = getResearchP11Engine();
    engine.setAllowlistPolicy({
      tenantId: TENANT,
      projectId: PROJECT,
      allowedDomains: ['docs.opcorbit.cn', 'reports.example.org'],
      controlledOnlineFetchApproved: true,
      now: NOW,
    });

    const fetchedUrls: string[] = [];
    const spyFetcher = vi.fn(
      async (url: string): Promise<ResearchFetchedDocument> => {
        fetchedUrls.push(url);
        if (url === 'https://docs.opcorbit.cn/guide/pricing-2026') {
          return {
            url,
            title: '2026 国内 SME 定价白皮书',
            bodyText: '事实：企业版默认支持按席位年付。判断：透明阶梯价有助于缩短 SME 审批周期。',
            evidenceDate: '2026-12-15',
            claims: [
              {
                claimText: '企业版默认支持按席位年付，起订 10 席位',
                claimKind: 'fact',
                locator: 'section:2.1#p1',
                excerpt: '企业版标准合同为按席位年付，最低 10 席位起订。',
                evidenceDate: '2026-12-15',
              },
              {
                claimText: '透明阶梯价能够缩短 SME 采购决策周期',
                claimKind: 'judgment',
                locator: 'section:2.4#p3',
                excerpt: '根据调研样本分析，阶梯报价平均缩短审批周期 30%。',
                evidenceDate: '2026-12-15',
              },
            ],
          };
        }
        if (url === 'https://sub.reports.example.org/counter-2026') {
          return {
            url,
            title: '2026 SME 采购反方抽样报告',
            bodyText: '反证：部分 20 人以下团队更倾向按月弹性订阅而非年付。',
            evidenceDate: '2026-12-22',
            claims: [
              {
                claimText: '20 人以下团队年付转化率偏低，更偏好按月付费',
                claimKind: 'fact',
                locator: 'table:3#row4',
                excerpt: '62% 的微型 SME 拒绝强制年付，优先选择按月结算。',
                evidenceDate: '2026-12-22',
                contradictsClaim: '企业版默认支持按席位年付，起订 10 席位',
                contradictionSeverity: 'high',
              },
            ],
          };
        }
        if (url === 'https://docs.opcorbit.cn/guide/timeout-doc') {
          throw new Error('Upstream 504 Gateway Timeout');
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    );

    const { result } = await engine.executeResearch({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      query: '国内 SME 报价模式与年付接受度调研',
      candidateUrls: [
        'https://docs.opcorbit.cn/guide/pricing-2026',
        'https://sub.reports.example.org/counter-2026', // valid subdomain of reports.example.org
        'https://docs.opcorbit.cn/guide/timeout-doc', // authorized but fetch fails
        'https://malicious.unapproved.org/scrape-me', // unauthorized -> 0 outbound calls
      ],
      knownGapTopics: ['华南制造业 2026 Q4 续费率'],
      fetcher: spyFetcher,
      now: NOW,
    });

    // Only the 3 authorized URLs touched the fetcher; unauthorized URL triggered 0 calls
    expect(spyFetcher).toHaveBeenCalledTimes(3);
    expect(fetchedUrls).not.toContain('https://malicious.unapproved.org/scrape-me');
    expect(result.audit.authorizedCount).toBe(3);
    expect(result.audit.blockedUnauthorizedCount).toBe(1);
    expect(result.audit.failedAuthorizedCount).toBe(1);
    expect(result.audit.unauthorizedOutboundRequests).toBe(0);

    // Structured outputs complete
    expect(result.sources).toHaveLength(2);
    expect(result.citations).toHaveLength(3);
    expect(result.facts).toHaveLength(1);
    expect(result.judgments).toHaveLength(1);
    expect(result.counterEvidence).toHaveLength(1);
    expect(result.counterEvidence[0]?.severity).toBe('high');
    expect(result.divergences).toHaveLength(1);
    expect(result.failedFetches).toHaveLength(2); // 1 unauthorized blocked + 1 authorized fetch error
    expect(result.unknowns.length).toBeGreaterThanOrEqual(2);
    expect(result.blockedUnauthorizedUrls).toEqual([
      'https://malicious.unapproved.org/scrape-me',
    ]);

    // Every verified citation passes ResearchCitationRecordSchema
    for (const cit of result.citations) {
      expect(ResearchCitationRecordSchema.safeParse(cit.citationRecord).success).toBe(true);
      expect(cit.citationRecord.status).toBe('verified_cited');
      expect(cit.locator.length).toBeGreaterThan(0);
      expect(cit.evidenceDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }

    // Follow-up check links back to source and increments version
    const targetSourceId = result.sources[0]!.sourceId;
    const follow = await engine.requestFollowUpCheck({
      tenantId: TENANT,
      actorId: ACTOR,
      researchId: result.researchId,
      focusTopic: '补查华南制造业 Q4 续费率',
      targetSourceId,
      additionalUrls: ['https://docs.opcorbit.cn/guide/q4-retention'],
      sourceDocumentsByUrl: {
        'https://docs.opcorbit.cn/guide/q4-retention': {
          url: 'https://docs.opcorbit.cn/guide/q4-retention',
          title: '2026 Q4 续费补充纪要',
          bodyText: '华南制造业样本 Q4 续费率为 84%。',
          evidenceDate: '2026-12-27',
        },
      },
      now: '2026-12-28T02:10:00.000Z',
    });

    expect(follow.result.version).toBe(2);
    expect(follow.result.sources).toHaveLength(3);
    expect(follow.followUp.targetSourceId).toBe(targetSourceId);
  });

  it('prevents per-request allowlist from widening tenant policy & blocks when controlledOnlineFetchApproved=false', () => {
    const decisionUnapproved = evaluateUrlAuthorization({
      rawUrl: 'https://docs.opcorbit.cn/public/a',
      allowedDomains: ['docs.opcorbit.cn'],
      controlledOnlineFetchApproved: false,
    });
    expect(decisionUnapproved.authorized).toBe(false);
    expect(decisionUnapproved.reason).toBe('blocked_unapproved_online_fetch');

    const decisionPrefix = evaluateUrlAuthorization({
      rawUrl: 'https://docs.opcorbit.cn/private/a',
      allowedDomains: ['docs.opcorbit.cn'],
      allowedUrlPrefixes: ['https://docs.opcorbit.cn/public/'],
      controlledOnlineFetchApproved: true,
    });
    expect(decisionPrefix.authorized).toBe(false);
    expect(decisionPrefix.reason).toBe('blocked_unauthorized_url');
  });

  it('enforces cross-tenant isolation on getResearchRun', async () => {
    const engine = getResearchP11Engine();
    const { result } = await engine.executeResearch({
      tenantId: TENANT,
      projectId: PROJECT,
      actorId: ACTOR,
      query: '租户隔离测试',
      candidateUrls: ['https://docs.opcorbit.cn/public/iso'],
      allowedDomains: ['docs.opcorbit.cn'],
      sourceDocumentsByUrl: {
        'https://docs.opcorbit.cn/public/iso': {
          url: 'https://docs.opcorbit.cn/public/iso',
          title: '隔离文档',
          bodyText: '租户甲专属文档',
          evidenceDate: '2026-12-28',
        },
      },
      now: NOW,
    });

    expect(engine.getResearchRun(TENANT, result.researchId)).not.toBeNull();
    expect(engine.getResearchRun('tenant_other_999', result.researchId)).toBeNull();
  });
});
