import { describe, expect, it } from 'vitest';
import { validateServerApprovalReceipt } from '../../../apps/mobile/src/runtime/inbox-actions';

type ReceiptInput = Parameters<typeof validateServerApprovalReceipt>[0];
type Envelope = 'nested' | 'flat';
type Projection = 'full' | 'receipt-id-only';

const draftId = 'drf_synthetic_target';
const projectId = 'proj_synthetic_target';
const opportunityId = 'opp_synthetic_target';
const expectedVersion = 6;
const renderedSha256 = 'a'.repeat(64);
const receiptId = 'appr_rcpt_synthetic';
const decisionId = 'dec_synthetic';
const approveRoute = '/api/v1/deliverables/drf_synthetic_target/approve';
const wrongDraftRoute = '/api/v1/deliverables/draft_wrong/approve';
const readRoute = '/api/v1/inbox/inb_synthetic/read';

function approvalFixture(projection: Projection = 'full') {
  const record: Record<string, unknown> = {
    draftId,
    projectId,
    opportunityId,
    version: expectedVersion,
    renderedSha256,
    status: 'approved_internal_only',
  };
  const decision: Record<string, unknown> = {
    decisionId,
    receiptId,
    approvedVersion: expectedVersion,
    approvedRenderedSha256: renderedSha256,
  };
  const approvalReceipt = {
    receiptId,
    resourceType: 'deliverable_draft',
    resourceId: draftId,
    projectId,
    opportunityId,
    version: expectedVersion,
    expectedRenderedSha256: renderedSha256,
  };
  const serverReceipt: Record<string, unknown> =
    projection === 'full' ? { ...approvalReceipt } : { receiptId };
  if (projection === 'receipt-id-only') delete record.version;

  const data: Record<string, unknown> = {
    approvalSigned: true,
    serverReceipt,
    deliverable: { record, approvalDecision: decision },
    externalMessagesSent: 0,
    ...(projection === 'full' ? { approvalReceipt } : {}),
  };
  return { data, record, decision, serverReceipt, approvalReceipt };
}

type ApprovalFixture = ReturnType<typeof approvalFixture>;

function input(
  fixture: ApprovalFixture,
  envelope: Envelope = 'nested',
  overrides: Partial<ReceiptInput> = {},
): ReceiptInput {
  return {
    actionKind: 'approve',
    routePath: approveRoute,
    payload: envelope === 'nested'
      ? { ok: true, status: 200, data: fixture.data }
      : fixture.data,
    expectedDraftId: draftId,
    expectedProjectId: projectId,
    expectedOpportunityId: opportunityId,
    expectedVersion,
    expectedRenderedSha256: renderedSha256,
    ...overrides,
  };
}

const success = { valid: true, receiptId, decisionId, resourceId: draftId };

function expectRejected(request: ReceiptInput) {
  const result = validateServerApprovalReceipt(request);
  expect(result).toMatchObject({ valid: false, receiptId: null });
  expect(result.decisionId).toBeUndefined();
  expect(result.resourceId).toBeUndefined();
}

describe('R6N deliverable approval receipts', () => {
  it('accepts the real route envelope with a signed record, decision and mirrored receipt', () => {
    expect(validateServerApprovalReceipt(input(approvalFixture()))).toMatchObject(success);
  });

  it('accepts the existing compact mobile projection with record digest fallback', () => {
    const fixture = approvalFixture('receipt-id-only');
    delete fixture.record.opportunityId;
    delete fixture.decision.approvedRenderedSha256;
    expect(validateServerApprovalReceipt(input(fixture, 'flat'))).toMatchObject(success);
  });

  it('rejects a different opportunity on the approved record', () => {
    const fixture = approvalFixture();
    fixture.record.opportunityId = 'opp_synthetic_other';
    expectRejected(input(fixture));
  });

  it('rejects approvedVersion string "5" when the submitted version is number 6', () => {
    const fixture = approvalFixture();
    fixture.decision.approvedVersion = '5';
    expectRejected(input(fixture));
  });

  it('rejects /api/v1/deliverables/draft_wrong/approve for the expected draft', () => {
    expectRejected(input(approvalFixture(), 'nested', { routePath: wrongDraftRoute }));
  });

  it('rejects a route and record that agree on a different draft from the request', () => {
    const fixture = approvalFixture('receipt-id-only');
    fixture.record.draftId = 'drf_synthetic_other';
    expectRejected(input(fixture, 'nested', {
      routePath: '/api/v1/deliverables/drf_synthetic_other/approve',
    }));
  });

  it('rejects contradictory routing when the optional draft expectation is omitted', () => {
    expectRejected(input(approvalFixture(), 'nested', {
      routePath: wrongDraftRoute,
      expectedDraftId: undefined,
    }));
  });

  const contradictoryFields: [string, keyof ApprovalFixture, string, unknown][] = [
    ['missing record draft', 'record', 'draftId', undefined],
    ['wrong record project', 'record', 'projectId', 'proj_synthetic_other'],
    ['non-string record project', 'record', 'projectId', 17],
    ['wrong record version', 'record', 'version', 5],
    ['string record version', 'record', 'version', '6'],
    ['missing approvedVersion', 'decision', 'approvedVersion', undefined],
    ['record digest disagreeing with the decision', 'record', 'renderedSha256', 'b'.repeat(64)],
    ['wrong persisted resource', 'serverReceipt', 'resourceId', 'drf_synthetic_other'],
    ['wrong persisted resource type', 'serverReceipt', 'resourceType', 'release'],
    ['wrong persisted project', 'serverReceipt', 'projectId', 'proj_synthetic_other'],
    ['wrong persisted opportunity', 'serverReceipt', 'opportunityId', 'opp_synthetic_other'],
    ['string persisted version', 'serverReceipt', 'version', '6'],
    ['wrong persisted digest', 'serverReceipt', 'expectedRenderedSha256', 'b'.repeat(64)],
    ['wrong mirrored opportunity', 'approvalReceipt', 'opportunityId', 'opp_synthetic_other'],
    ['only a legacy receipt alias', 'data', 'serverReceipt', undefined],
    ['read-only response', 'data', 'readDoesNotClose', true],
  ];

  it.each(contradictoryFields)('rejects %s', (_name, section, key, value) => {
    const fixture = approvalFixture();
    const fields: Record<string, unknown> = fixture[section];
    if (value === undefined) delete fields[key];
    else fields[key] = value;
    expectRejected(input(fixture));
  });

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects non-contract version %s even when both copies match the request',
    (version) => {
      const fixture = approvalFixture('receipt-id-only');
      fixture.record.version = version;
      fixture.decision.approvedVersion = version;
      expectRejected(input(fixture, 'nested', { expectedVersion: version }));
    },
  );

  it('verifies 2,048 distinct approval scenarios against independently labelled business rules', () => {
    const envelopes = ['nested', 'flat'] as const;
    const projections = ['full', 'receipt-id-only'] as const;
    const routes: { name: string; path: string; expected?: string; accepted: boolean }[] = [
      { name: 'requested draft', path: approveRoute, expected: draftId, accepted: true },
      { name: 'draft inferred from route and record', path: approveRoute, accepted: true },
      {
        name: 'different draft',
        path: '/api/v1/deliverables/drf_synthetic_other/approve',
        expected: draftId,
        accepted: false,
      },
      { name: 'different draft without expected hint', path: wrongDraftRoute, accepted: false },
      { name: 'inbox read', path: readRoute, expected: draftId, accepted: false },
      { name: 'release action', path: '/api/v1/releases', expected: draftId, accepted: false },
      { name: 'non-approval suffix', path: `${approveRoute}/preview`, expected: draftId, accepted: false },
      { name: 'approval query', path: `${approveRoute}?preview=true`, expected: draftId, accepted: false },
    ];
    const opportunities = [
      { name: 'same opportunity', value: opportunityId, accepted: true },
      { name: 'omitted in record projection', value: undefined, accepted: true },
      { name: 'another opportunity', value: 'opp_synthetic_other', accepted: false },
      { name: 'explicit null opportunity', value: null, accepted: false },
    ];
    const versions = [
      { name: 'matching number', value: expectedVersion, accepted: true },
      { name: 'stale number', value: 5, accepted: false },
      { name: 'matching digits as string', value: '6', accepted: false },
      { name: 'stale digits as string', value: '5', accepted: false },
    ];
    const signedProof = { signed: true, linked: receiptId, status: 'approved_internal_only' };
    const proofs = [
      { ...signedProof, name: 'signed and linked', accepted: true },
      { ...signedProof, name: 'unsigned', signed: false, accepted: false },
      { ...signedProof, name: 'different receipt', linked: 'appr_rcpt_other', accepted: false },
      { ...signedProof, name: 'returned for revision', status: 'returned_for_revision', accepted: false },
    ];
    const formats = envelopes.flatMap((envelope) =>
      projections.map((projection) => ({ envelope, projection })),
    );
    const targets = routes.flatMap((route) =>
      opportunities.map((opportunity) => ({ route, opportunity })),
    );
    const decisions = versions.flatMap((version) =>
      proofs.map((proof) => ({ version, proof })),
    );
    const seen = new Set<string>();
    const observedInputs = new Set<string>();
    const failures: string[] = [];
    let approved = 0;
    let cases = 0;

    for (const { envelope, projection } of formats) {
      for (const { route, opportunity } of targets) {
        for (const { version, proof } of decisions) {
          const key = [
            envelope, projection, route.name, opportunity.name, version.name, proof.name,
          ].join(' | ');
          seen.add(key);
          const fixture = approvalFixture(projection);
          if (opportunity.value === undefined) delete fixture.record.opportunityId;
          else fixture.record.opportunityId = opportunity.value;
          fixture.decision.approvedVersion = version.value;
          fixture.decision.receiptId = proof.linked;
          fixture.record.status = proof.status;
          fixture.data.approvalSigned = proof.signed;
          const request = input(fixture, envelope, {
            routePath: route.path,
            expectedDraftId: route.expected,
          });
          observedInputs.add(JSON.stringify(request));

          const shouldApprove =
            route.accepted && opportunity.accepted && version.accepted && proof.accepted;
          const expected = shouldApprove ? success : {
            valid: false,
            receiptId: null,
            decisionId: undefined,
            resourceId: undefined,
          };
          const actual = validateServerApprovalReceipt(request);
          if (
            actual.valid !== expected.valid || actual.receiptId !== expected.receiptId ||
            actual.decisionId !== expected.decisionId || actual.resourceId !== expected.resourceId
          ) {
            failures.push(`${key}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
          }
          if (shouldApprove) approved++;
          cases++;
        }
      }
    }

    expect(cases).toBe(2048);
    expect(seen.size).toBe(cases);
    expect(observedInputs.size).toBe(cases);
    expect(approved).toBe(16);
    expect(failures.length, failures.slice(0, 8).join('\n')).toBe(0);
    console.log(`R6N_CASES=${cases}`);
  });
});
