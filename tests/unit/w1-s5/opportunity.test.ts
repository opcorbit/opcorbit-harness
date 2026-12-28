import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UniformNotFoundErrorSchema } from '@contracts/http-sse';
import { FrontendAuthorizedProjectionSchema } from '@contracts/opportunity';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import {
  OpportunityDetailView,
  SOURCE_READONLY_STATEMENT,
  applyEvidenceSupplement,
  evaluateThreeFieldChecklist,
  listAuthorizedOpportunitySummaries,
  resolveOpportunityById,
  runL0ImpactCheck,
} from '@features/opportunity';

describe('W1-S5 · X5 03 Opportunity Verification, Supplement & G05 Uniform 404', () => {
  const fixtures = loadSyntheticFixtures();

  it('lists strictly authorized synthetic opportunities only', () => {
    const list = listAuthorizedOpportunitySummaries(fixtures);
    expect(list.map((o) => o.opportunityId)).toEqual([
      'opp_alpha_001',
      'opp_beta_002',
    ]);
    expect(list[0]!.sourceReadOnly).toBe(true);
    expect(list[0]!.visibleReleaseCount).toBe(1);
  });

  it('returns identical G05 uniform 404 for unauthorized opp_forbidden_999 and nonexistent IDs with zero existence leak', () => {
    const forbidden = resolveOpportunityById(fixtures, 'opp_forbidden_999');
    const nonexistent = resolveOpportunityById(fixtures, 'opp_does_not_exist');

    expect(forbidden.found).toBe(false);
    expect(nonexistent.found).toBe(false);

    if (!forbidden.found && !nonexistent.found) {
      expect(UniformNotFoundErrorSchema.parse(forbidden.error)).toEqual(
        UniformNotFoundErrorSchema.parse(nonexistent.error),
      );
      expect(forbidden.error.status).toBe(404);
      expect(forbidden.error.code).toBe('RESOURCE_NOT_FOUND');
      expect(forbidden.error.message).toBe('Resource not found');
    }

    const html = renderToStaticMarkup(
      createElement(OpportunityDetailView, {
        requestedId: 'opp_forbidden_999',
        lookup: forbidden,
      }),
    );
    expect(html).toContain('data-testid="opportunity-uniform-404"');
    expect(html).toContain('Resource not found');
    expect(html).not.toContain('SYNTH_ALPHA_CANARY_901A');
    expect(html).not.toContain('SYNTH_BETA_CANARY_407B');
  });

  it('separates 4-section evidence board strictly and omits hidden dependencies from frontend projection', () => {
    const lookup = resolveOpportunityById(fixtures, 'opp_alpha_001');
    expect(lookup.found).toBe(true);
    if (!lookup.found) return;

    const detail = lookup.detail;
    expect(detail.sourceLedgerReadOnly).toBe(true);
    expect(detail.sourceReadOnlyStatement).toBe(SOURCE_READONLY_STATEMENT);
    expect(detail.facts.length).toBe(4);
    expect(detail.conflicts.length).toBeGreaterThanOrEqual(2); // quote conflict + expired schedule
    expect(detail.missingEvidence.some((m) => m.itemKey === 'buyer_signoff')).toBe(
      true,
    );
    expect(detail.nextSteps.length).toBeGreaterThan(0);

    // G05 Dual-Answer Ground Truth #2: hidden dependents never present in frontend model
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain('rel_alpha_hidden_002');
    expect(serialized).not.toContain('art_alpha_hidden_002');

    const html = renderToStaticMarkup(
      createElement(OpportunityDetailView, {
        requestedId: 'opp_alpha_001',
        lookup,
      }),
    );
    expect(html).toContain('data-testid="evidence-section-facts"');
    expect(html).toContain('data-testid="evidence-section-conflicts"');
    expect(html).toContain('data-testid="evidence-section-missing"');
    expect(html).toContain('data-testid="evidence-section-next-steps"');
    expect(html).toContain(SOURCE_READONLY_STATEMENT);
    expect(html).toContain('data-testid="evidence-version-badge"');
    expect(html).toContain('data-testid="release-three-field-checklist"');
  });

  it('handles Evidence Supplement with If-Match, bumps version, invalidates stale approvals, and marks Opp B unaffected (US-038)', () => {
    const lookup = resolveOpportunityById(fixtures, 'opp_alpha_001');
    expect(lookup.found).toBe(true);
    if (!lookup.found) return;

    // 1. Stale If-Match rejected
    const staleRes = applyEvidenceSupplement(lookup.detail, {
      sourceTitle: '补件测试',
      excerpt: '测试摘录',
      observedDate: '2026-12-27',
      relatedMissingKey: 'buyer_signoff',
      ifMatchVersion: 99,
      revoked: false,
      mode: 'offline_draft_uncommitted',
    });
    expect(staleRes.ok).toBe(false);

    // 2. Revoked session blocks submission
    const revokedRes = applyEvidenceSupplement(lookup.detail, {
      sourceTitle: '补件测试',
      excerpt: '测试摘录',
      observedDate: '2026-12-27',
      relatedMissingKey: 'buyer_signoff',
      ifMatchVersion: 1,
      revoked: true,
      mode: 'offline_draft_uncommitted',
    });
    expect(revokedRes.ok).toBe(false);

    // 3. Valid supplement bumps version and invalidates stale approvals immediately
    const validRes = applyEvidenceSupplement(lookup.detail, {
      sourceTitle: '买单人书面签认件',
      excerpt: '确认项目预算与范围边界，仅限内部审核',
      observedDate: '2026-12-27',
      relatedMissingKey: 'buyer_signoff',
      ifMatchVersion: 1,
      revoked: false,
      mode: 'offline_draft_uncommitted',
    });
    expect(validRes.ok).toBe(true);
    if (!validRes.ok) return;

    expect(validRes.nextState.evidenceVersion).toBe(2);
    expect(validRes.nextState.staleApprovalsInvalidated).toBe(true);
    expect(validRes.invalidatedReleaseCount).toBe(1);
    expect(validRes.invalidatedArtifactCount).toBe(1);
    expect(validRes.nextState.visibleReleases[0]!.status).toBe('invalidated');
    expect(validRes.nextState.visibleArtifacts[0]!.approvalStatus).toBe(
      'invalidated',
    );

    // Validate L0 impact projection against frozen contract
    const validatedProjection = FrontendAuthorizedProjectionSchema.parse(
      validRes.impact.projection,
    );
    expect(validatedProjection.hiddenDependencyMetadataPresent).toBe(false);
    expect(validatedProjection.authorizedVisibleInvalidatedCount).toBe(2);
    expect(validRes.impact.unaffectedOpportunityId).toBe('opp_beta_002');
  });

  it('validates 3-field 03->04 release checklist blockers and revocation disablement', () => {
    const lookup = resolveOpportunityById(fixtures, 'opp_alpha_001');
    expect(lookup.found).toBe(true);
    if (!lookup.found) return;

    // Initially blocked by missing buyer_signoff
    const initialReadiness = evaluateThreeFieldChecklist(lookup.detail, false);
    expect(initialReadiness.canSubmitPrep).toBe(false);
    expect(initialReadiness.blockingMissingItems.length).toBe(1);

    // After supplementing buyer_signoff and selecting all 3 fields -> ready when not revoked
    const supp = applyEvidenceSupplement(lookup.detail, {
      sourceTitle: '买单人签字扫描',
      excerpt: '已核对买单人身份',
      observedDate: '2026-12-27',
      relatedMissingKey: 'buyer_signoff',
      ifMatchVersion: 1,
      revoked: false,
      mode: 'offline_draft_uncommitted',
    });
    expect(supp.ok).toBe(true);
    if (!supp.ok) return;

    const allChecked = {
      ...supp.nextState,
      threeFieldChecklist: supp.nextState.threeFieldChecklist.map((item) => ({
        ...item,
        selected: true,
      })),
    };

    expect(evaluateThreeFieldChecklist(allChecked, false).canSubmitPrep).toBe(
      true,
    );
    // Revocation immediately disables prep button
    expect(evaluateThreeFieldChecklist(allChecked, true).canSubmitPrep).toBe(
      false,
    );

    // Direct L0 impact check on Opp B shows Opp A unaffected
    const betaLookup = resolveOpportunityById(fixtures, 'opp_beta_002');
    expect(betaLookup.found).toBe(true);
    if (!betaLookup.found) return;
    const betaImpact = runL0ImpactCheck(betaLookup.detail);
    expect(betaImpact.unaffectedOpportunityId).toBe('opp_alpha_001');
  });
});
