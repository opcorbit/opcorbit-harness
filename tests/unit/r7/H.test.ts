import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  AnnotationsP3Service,
  type ManagedAnnotationRecord,
  type MediaKind,
  type P3ServiceResult,
  type ReviseDeliverableVersionOutput,
} from '@/artifacts/annotations-p3';
import { ArtifactVaultService } from '@/artifacts/vault-service';
import { ReleaseStore } from '@/domain/releases';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';

const deliverableId = 'deliv_opp_beta_002';
const reviewer = loadSyntheticFixtures().actors.find(
  (actor) => actor.actorId === 'single_sme_owner',
);
if (!reviewer) throw new Error('Missing synthetic owner');
const actor = reviewer;

const times = {
  attached: '2026-12-28T10:00:00.000Z',
  first: '2026-12-28T11:00:00.000Z',
  second: '2026-12-28T12:00:00.000Z',
  resigned: '2026-12-28T13:00:00.000Z',
  later: '2026-12-28T14:00:00.000Z',
};

const requestId = 'req_r7h_synthetic';
const region = { x: 12, y: 18, width: 72, height: 36 };
const bbox = 'bbox:12,18,72,36';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const originalRegion = digest('synthetic screenshot region: original');
const changedRegion = digest('synthetic screenshot region: modified');
const companionOffset = { startOffset: 0, endOffset: 5 };

function success<T>(result: P3ServiceResult<T>): T {
  if (!result.ok) throw new Error(`Unexpected ${result.status} ${result.code}`);
  return result.data;
}

function setup() {
  const service = new AnnotationsP3Service(new ArtifactVaultService(new ReleaseStore()));
  const target = service.listAuthorizedDeliverables(actor).find(
    (deliverable) => deliverable.deliverableId === deliverableId,
  );
  if (!target) throw new Error('Missing synthetic v1 deliverable');
  const content = target.contentUtf8;
  return {
    service,
    target,
    content,
    offset: { startOffset: content.length - 12, endOffset: content.length },
  };
}

function attach(
  service: AnnotationsP3Service,
  mediaKind: MediaKind,
  contentOffset: { startOffset: number; endOffset: number },
): string {
  return success(service.createAnnotation({
    actor,
    deliverableId,
    mediaKind,
    anchorSelector: 'synthetic review anchor',
    commentText: 'Offline synthetic review',
    ...(mediaKind === 'screenshot_region'
      ? { screenshotRegion: { ...region, regionDigestSha256: originalRegion } }
      : { contentOffset }),
    now: times.attached,
    requestId,
  })).record.annotationId;
}

function revise(
  service: AnnotationsP3Service,
  newVersion: number,
  newContentUtf8: string,
  now: string,
  updatedScreenshotRegions?: Record<string, string>,
) {
  return service.reviseDeliverableVersion({
    actor,
    deliverableId,
    newVersion,
    newContentUtf8,
    updatedScreenshotRegions,
    originalToolRevisionRef: 'offline editor revision',
    requestId,
    now,
  });
}

function annotation(service: AnnotationsP3Service, id: string): ManagedAnnotationRecord {
  return success(service.getAnnotationConstantWork(actor, id, requestId));
}

function gate(service: AnnotationsP3Service) {
  return service.checkDeliverableApprovalGate(actor, deliverableId, requestId);
}

function expectedRevision(lost: string[], preserved: string[]) {
  return {
    recheckedAnnotationsCount: lost.length + preserved.length,
    lostAnchorAnnotationIds: [...lost].sort(),
    preservedAnnotationIds: [...preserved].sort(),
    approvalBlockedByLostAnchors: lost.length > 0,
    errorCodeIfBlocked: lost.length ? 'ANCHOR_LOST_RESELECT_REQUIRED' : null,
  };
}

function revisionState(output: ReviseDeliverableVersionOutput) {
  const { deliverable, ...state } = output;
  return state;
}

function checkGate(service: AnnotationsP3Service, version: number, lost: string[], total: number) {
  const result = gate(service);
  if (lost.length) {
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'ANCHOR_LOST_RESELECT_REQUIRED',
      details: { deliverableId, artifactVersion: version, lostAnchorAnnotationIds: [...lost].sort() },
    });
  } else {
    expect(result).toEqual({
      ok: true,
      data: { deliverableId, artifactVersion: version, approvalReady: true, totalAnnotations: total, lostAnchorCount: 0 },
    });
  }
}

function resign(
  service: AnnotationsP3Service,
  id: string,
  mediaKind: MediaKind,
  expectedVersion: number,
  confirmed: boolean,
) {
  return service.reselectAndResignAnnotation({
    actor,
    annotationId: id,
    newAnchorSelector: 'new synthetic selection',
    ...(mediaKind === 'screenshot_region'
      ? { screenshotRegion: { ...region, x: 30, regionDigestSha256: changedRegion } }
      : { contentOffset: companionOffset }),
    expectedDeliverableVersion: expectedVersion,
    resignConfirmed: confirmed,
    requestId,
    now: times.resigned,
  });
}

it.each(['document_text', 'screenshot_region'] as const)(
  'keeps a restored v1 %s anchor blocked in v3 until confirmed re-sign',
  (mediaKind) => {
    const { service, target, content, offset } = setup();
    expect(target.artifactVersion).toBe(1);
    const id = attach(service, mediaKind, offset);
    const initial = annotation(service, id);
    const v2Content = mediaKind === 'document_text' ? content.slice(0, offset.startOffset) : content;
    const v2Regions = mediaKind === 'screenshot_region' ? { [bbox]: changedRegion } : undefined;
    const v3Regions = mediaKind === 'screenshot_region' ? { [bbox]: originalRegion } : undefined;

    const v2 = success(revise(service, 2, v2Content, times.first, v2Regions));
    expect(revisionState(v2)).toEqual(expectedRevision([id], []));
    const lost = annotation(service, id);
    expect(lost.record).toMatchObject({
      anchorStatus: 'anchor_lost_reselect_required',
      versionedResignRequired: true,
      artifactVersion: 1,
      artifactSha256: initial.record.artifactSha256,
    });
    expect(lost.lostAnchorReason).toBeTruthy();
    checkGate(service, 2, [id], 1);

    const v3 = success(revise(service, 3, content, times.second, v3Regions));
    expect(v3.deliverable.artifactSha256).toBe(target.artifactSha256);
    expect(annotation(service, id)).toEqual(lost);
    checkGate(service, 3, [id], 1);
    expect(revisionState(v3)).toEqual(expectedRevision([id], []));

    expect(resign(service, id, mediaKind, 3, false)).toMatchObject({
      ok: false, status: 422, code: 'RESIGN_CONFIRMATION_REQUIRED',
    });
    expect(resign(service, id, mediaKind, 2, true)).toMatchObject({
      ok: false, status: 412, code: 'VERSION_MISMATCH',
    });
    expect(annotation(service, id)).toEqual(lost);
    checkGate(service, 3, [id], 1);

    const reattached = success(resign(service, id, mediaKind, 3, true));
    expect(reattached.record).toMatchObject({
      anchorStatus: 'reattached',
      versionedResignRequired: false,
      artifactVersion: 3,
      artifactSha256: v3.deliverable.artifactSha256,
    });
    expect(reattached.record.anchorSelector).not.toBe(lost.record.anchorSelector);
    expect(reattached).toMatchObject({
      lostAnchorReason: null,
      resignedAt: times.resigned,
      resignedByActorId: actor.actorId,
      resignDigestSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    checkGate(service, 3, [], 1);

    const v4 = success(revise(service, 4, content, times.later));
    expect(revisionState(v4)).toEqual(expectedRevision([], [id]));
    expect(annotation(service, id)).toEqual(reattached);
    checkGate(service, 4, [], 1);

    const v5 = success(revise(service, 5, 'A fresh document', times.later, {}));
    expect(revisionState(v5)).toEqual(expectedRevision([id], []));
    checkGate(service, 5, [id], 1);
  },
);

const invalidVersions: { label: string; value: unknown }[] = [
  { label: 'zero', value: 0 },
  { label: 'negative zero', value: -0 },
  { label: 'negative integer', value: -1 },
  { label: 'fraction', value: 2.5 },
  { label: 'numeric string', value: '3' },
  { label: 'positive infinity', value: Infinity },
  { label: 'negative infinity', value: -Infinity },
  { label: 'NaN', value: NaN },
  { label: 'unsafe integer', value: Number.MAX_SAFE_INTEGER + 1 },
  { label: 'null', value: null },
  { label: 'undefined', value: undefined },
  { label: 'boolean', value: true },
  { label: 'bigint', value: 3n },
  { label: 'boxed number', value: Object(3) },
  { label: 'symbol', value: Symbol('v3') },
  { label: 'current version', value: 2 },
  { label: 'older version', value: 1 },
];

function snapshot(service: AnnotationsP3Service) {
  return {
    deliverables: service.listAuthorizedDeliverables(actor),
    annotations: service.listAuthorizedAnnotations(actor),
    gate: gate(service),
    boardVersion: service.getBoardVersion(),
  };
}

it.each(invalidVersions)('rejects $label and leaves the board unchanged', ({ value }) => {
  const { service, content, offset } = setup();
  const lost = attach(service, 'document_text', offset);
  const preserved = attach(service, 'screenshot_region', offset);
  const v2 = success(revise(service, 2, content.slice(0, offset.startOffset), times.first));
  expect(revisionState(v2)).toEqual(expectedRevision([lost], [preserved]));
  const before = snapshot(service);

  const result = revise(service, value as number, 'Changed text', times.second, {});
  expect.soft(result).toMatchObject({ ok: false, status: 409, code: 'VERSION_MISMATCH' });
  expect(snapshot(service)).toEqual(before);
});

type Evidence = 'matching' | 'changed' | 'missing';

const evidenceStates = ['matching', 'changed', 'missing'] as const;
const mediaKinds = ['document_text', 'pdf_page', 'screenshot_region'] as const;
const companionProfiles = [
  { present: false, firstMatches: true, secondMatches: true },
  { present: true, firstMatches: true, secondMatches: true },
  { present: true, firstMatches: false, secondMatches: true },
  { present: true, firstMatches: true, secondMatches: false },
] as const;
const versionPairs = [[2, 3], [4, 9], [2, Number.MAX_SAFE_INTEGER]] as const;
const resignModes = ['none', 'unconfirmed', 'stale', 'confirmed'] as const;

type Scenario = {
  media: MediaKind;
  first: Evidence;
  second: Evidence;
  companion: (typeof companionProfiles)[number];
  versions: (typeof versionPairs)[number];
  resignMode: (typeof resignModes)[number];
};

function revisionEvidence(
  media: MediaKind,
  content: string,
  start: number,
  evidence: Evidence,
  companionMatches: boolean,
) {
  const prefix = companionMatches ? content.slice(0, start) : '!!!!!' + content.slice(5, start);
  const excerpt = content.slice(start);
  if (media === 'screenshot_region') {
    const regions: Record<string, string> = evidence === 'missing'
      ? {}
      : { [bbox]: evidence === 'matching' ? originalRegion : changedRegion };
    return { text: prefix + excerpt + '\nScreenshot revision', regions };
  }
  if (evidence === 'missing') return { text: prefix };
  return { text: prefix + (evidence === 'matching' ? excerpt : '~'.repeat(excerpt.length)) };
}

function checkScenario(test: Scenario) {
  const { media, first, second, companion, versions, resignMode } = test;
  const { service, content, offset } = setup();
  const mainId = attach(service, media, offset);
  const companionId = companion.present ? attach(service, 'document_text', companionOffset) : null;
  const total = companion.present ? 2 : 1;

  // The oracle uses the input scenarios and their history, independent of offsets and digests.
  const stages = [
    {
      version: versions[0], evidence: first, companionMatches: companion.firstMatches,
      mainLost: first !== 'matching', companionLost: !companion.firstMatches, now: times.first,
    },
    {
      version: versions[1], evidence: second, companionMatches: companion.secondMatches,
      mainLost: first !== 'matching' || second !== 'matching',
      companionLost: !companion.firstMatches || !companion.secondMatches, now: times.second,
    },
  ] as const;
  const boardBefore = service.getBoardVersion();

  for (const stage of stages) {
    const { text, regions } = revisionEvidence(media, content, offset.startOffset, stage.evidence, stage.companionMatches);
    const output = success(revise(service, stage.version, text, stage.now, regions));
    expect(output.deliverable.artifactVersion).toBe(stage.version);
    expect(output.deliverable.artifactSha256).toBe(digest(text));

    const lost: string[] = [];
    const preserved: string[] = [];
    (stage.mainLost ? lost : preserved).push(mainId);
    if (companionId) (stage.companionLost ? lost : preserved).push(companionId);
    expect(revisionState(output)).toEqual(expectedRevision(lost, preserved));
    checkGate(service, stage.version, lost, total);

    for (const id of [...lost, ...preserved]) {
      expect(annotation(service, id).record).toMatchObject({
        artifactVersion: 1,
        anchorStatus: lost.includes(id) ? 'anchor_lost_reselect_required' : 'attached',
        versionedResignRequired: lost.includes(id),
      });
    }
  }
  expect(service.getBoardVersion()).toBe(boardBefore + stages.length);

  const last = stages[1];
  let mainLost: boolean = last.mainLost;
  if (resignMode !== 'none') {
    const before = snapshot(service);
    const result = resign(service, mainId, media, resignMode === 'stale' ? versions[0] : last.version, resignMode !== 'unconfirmed');
    if (!mainLost) {
      expect(result).toMatchObject({ ok: false, status: 409, code: 'ANCHOR_NOT_LOST' });
    } else if (resignMode === 'unconfirmed') {
      expect(result).toMatchObject({ ok: false, status: 422, code: 'RESIGN_CONFIRMATION_REQUIRED' });
    } else if (resignMode === 'stale') {
      expect(result).toMatchObject({ ok: false, status: 412, code: 'VERSION_MISMATCH' });
    } else {
      const updated = success(result);
      expect(updated.record).toMatchObject({
        anchorStatus: 'reattached', versionedResignRequired: false, artifactVersion: last.version,
      });
      expect(service.getBoardVersion()).toBe(before.boardVersion + 1);
      mainLost = false;
    }
    if (!result.ok) expect(snapshot(service)).toEqual(before);
  }
  const remaining = mainLost ? [mainId] : [];
  if (companionId && last.companionLost) remaining.push(companionId);
  checkGate(service, last.version, remaining, total);
}

it('checks the deterministic US-125 scenario matrix', () => {
  const seen = new Set<string>();
  const examples: string[] = [];
  let failures = 0;
  for (const media of mediaKinds) {
    for (const first of evidenceStates) {
      for (const second of evidenceStates) {
        for (const companion of companionProfiles) {
          for (const versions of versionPairs) {
            for (const resignMode of resignModes) {
              const key = JSON.stringify([media, first, second, companion, versions, resignMode]);
              expect(seen.has(key), key).toBe(false);
              seen.add(key);
              try {
                checkScenario({ media, first, second, companion, versions, resignMode });
              } catch (error) {
                failures += 1;
                if (examples.length < 3) examples.push(`${key}: ${String(error)}`);
              }
            }
          }
        }
      }
    }
  }
  expect(seen.size).toBe(1296);
  console.log(`R7H_CASES=${seen.size}`);
  expect(failures, examples.join('\n')).toBe(0);
});
