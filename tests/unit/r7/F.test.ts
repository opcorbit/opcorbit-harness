import { createHash } from 'node:crypto';
import type { Actor } from '@contracts/identity';
import {
  ArtifactVaultService,
  type DownloadReceiptRecord,
  type FetchArtifactAction,
  type StoredArtifactEntry,
} from '@/artifacts/vault-service';
import { ReleaseStore } from '@/domain/releases';
import { describe, expect, it } from 'vitest';

const tenantId = 'tenant_synth_001';
const primary = {
  projectId: 'proj_synth_pilot_a',
  opportunityId: 'opp_alpha_001',
  releaseId: 'rel_alpha_visible_001',
};
const otherRelease = { ...primary, releaseId: 'rel_alpha_hidden_002' };
const otherOpportunity = {
  projectId: 'proj_synth_pilot_b',
  opportunityId: 'opp_beta_002',
  releaseId: 'rel_beta_active_001',
};
const actor: Actor = {
  actorId: 'r7f_synthetic_owner',
  tenantId,
  displayName: 'R7F synthetic owner',
  role: 'sme_owner',
  allowedProjectIds: [primary.projectId, otherOpportunity.projectId],
  active: true,
};
const subjectId = 'art_r7f_subject';
const anchorId = 'art_r7f_anchor';
const createdAt = '2026-12-28T03:00:00.000Z';
const revokedAt = '2026-12-28T03:01:00.000Z';
const now = '2026-12-28T03:02:00.000Z';
const reason = 'synthetic withdrawal';
const textBytes = new TextEncoder().encode('合成附件');
const binaryBytes = Uint8Array.of(0, 255, 19, 128);
const emptyBytes = new Uint8Array(0);
const receiptId = 'rcpt_r7f_synthetic';
const actions = ['preview', 'download'] as const;
const revokedResult = { ok: false, status: 410, code: 'ARTIFACT_REVOKED_OR_SUPERSEDED' };

function snapshot(
  artifactId = subjectId,
  binding = primary,
  bytes = textBytes,
): StoredArtifactEntry {
  return {
    record: {
      ...binding,
      tenantId,
      artifactId,
      artifactKind: 'brand_onepager_04',
      version: 1,
      sha256Digest: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.byteLength,
      storageZone: 'isolated_immutable_vault',
      evidenceVersion: 1,
      policyEpoch: 1,
      approvalStatus: 'approved_internal_only',
      externalDistributionForbidden: true,
      createdAt,
    },
    bytes: new Uint8Array(bytes),
    visibleToOperator: true,
    originalReleaseEpoch: 1,
    controlEpoch: 1,
    sessionId: null,
    supersededByArtifactId: null,
    revokedAt: null,
    revocationReason: null,
  };
}

function makeReceipt(entry: StoredArtifactEntry): DownloadReceiptRecord {
  const { record } = entry;
  return {
    serverReleaseReceiptId: receiptId,
    artifactId: record.artifactId,
    releaseId: record.releaseId,
    tenantId: record.tenantId,
    projectId: record.projectId,
    requestedByActorId: actor.actorId,
    serverReleasedSha256: record.sha256Digest,
    byteLength: record.byteLength,
    originalReleaseEpoch: entry.originalReleaseEpoch,
    sessionId: entry.sessionId,
    serverReceiptOnlyDoesNotProveLocalSave: true,
    issuedAt: createdAt,
  };
}

function makeVault() {
  return new ArtifactVaultService(new ReleaseStore());
}

function readEntry(vault: ArtifactVaultService, artifactId = subjectId) {
  const entry = vault.getEntrySnapshot(artifactId);
  if (!entry) throw new Error(`Missing synthetic artifact ${artifactId}`);
  return entry;
}

function storeArtifact(vault: ArtifactVaultService) {
  const stored = vault.storeImmutableArtifact({
    ...primary,
    artifactId: subjectId,
    tenantId,
    content: textBytes,
    artifactKind: 'brand_onepager_04',
    evidenceVersion: 1,
    policyEpoch: 1,
    approvalStatus: 'approved_internal_only',
    createdAt,
  });
  expect(stored).toMatchObject({ ok: true });
  return readEntry(vault);
}

function fetchArtifact(
  vault: ArtifactVaultService,
  action: FetchArtifactAction,
  artifactId = subjectId,
  viewer = actor,
) {
  return vault.authorizeAndFetchArtifact({
    actor: viewer,
    artifactId,
    action,
    now,
    requestId: 'req_r7f_synthetic',
  });
}

function reopen(
  vault: ArtifactVaultService,
  entry: StoredArtifactEntry,
  id?: string,
  bytes = entry.bytes,
) {
  return vault.verifyReopenedBytes({
    actor,
    artifactId: entry.record.artifactId,
    releaseId: entry.record.releaseId,
    serverReleaseReceiptId: id,
    reopenedBytes: bytes,
    verifiedAt: now,
  }, 'req_r7f_synthetic');
}

function withoutBytes(entry: StoredArtifactEntry): StoredArtifactEntry {
  return { ...entry, bytes: emptyBytes };
}

describe('R7F normal controls', () => {
  it('restarts, reuses warm bytes on an empty reread, and reopens a real download receipt', () => {
    const original = makeVault();
    const before = storeArtifact(original);
    const downloaded = fetchArtifact(original, 'download');
    if (!downloaded.ok) throw new Error(downloaded.code);

    const restarted = makeVault();
    restarted.hydrateFromPersisted([before], [downloaded.receipt]);
    restarted.hydrateFromPersisted([withoutBytes(before)], []);

    expect(restarted.getReceipt(downloaded.receipt.serverReleaseReceiptId)).toEqual(downloaded.receipt);
    expect(fetchArtifact(restarted, 'preview')).toMatchObject({ ok: true, bytes: textBytes });
    expect(reopen(restarted, before, downloaded.receipt.serverReleaseReceiptId, downloaded.bytes))
      .toMatchObject({ ok: true, verification: { verified: true, serverReceiptOnlyDoesNotProveLocalSave: true } });
    expect(reopen(restarted, before, downloaded.receipt.serverReleaseReceiptId, binaryBytes))
      .toMatchObject({ ok: true, verification: { verified: false } });
    expect(reopen(restarted, before, downloaded.receipt.serverReleaseReceiptId, emptyBytes))
      .toMatchObject({ ok: false, status: 422, code: 'EMPTY_REOPENED_FILE' });
  });

  it('backfills an active metadata-only row with matching content', () => {
    const vault = makeVault();
    const full = snapshot();
    vault.hydrateFromPersisted([withoutBytes(full)], []);
    expect(fetchArtifact(vault, 'download')).toMatchObject({
      ok: false, status: 409, code: 'INTEGRITY_DIGEST_MISMATCH',
    });
    vault.hydrateFromPersisted([full], []);
    expect(fetchArtifact(vault, 'download')).toMatchObject({ ok: true, bytes: full.bytes });
  });

  it('hydrates a persisted withdrawal into a new vault', () => {
    const original = makeVault();
    storeArtifact(original);
    original.invalidateByRelease(primary.releaseId, reason, revokedAt);
    const withdrawn = readEntry(original);

    const restarted = makeVault();
    restarted.hydrateFromPersisted([withdrawn], [makeReceipt(withdrawn)]);
    expect(readEntry(restarted)).toEqual(withdrawn);
    expect(fetchArtifact(restarted, 'download')).toMatchObject(revokedResult);
    expect(reopen(restarted, withdrawn, receiptId)).toMatchObject(revokedResult);
  });

  it('allows explicit transaction rollback to restore an entry and delete its staged receipt', () => {
    const vault = makeVault();
    const before = storeArtifact(vault);
    const staged = fetchArtifact(vault, 'download');
    if (!staged.ok) throw new Error(staged.code);
    vault.invalidateByOpportunity(primary.opportunityId, reason, revokedAt);
    expect(fetchArtifact(vault, 'download')).toMatchObject(revokedResult);

    vault.restoreEntrySnapshot(subjectId, before, staged.receipt.serverReleaseReceiptId);
    vault.hydrateFromPersisted([withoutBytes(before)], []);
    expect(readEntry(vault)).toEqual(before);
    expect(vault.getReceipt(staged.receipt.serverReleaseReceiptId)).toBeNull();
    expect(fetchArtifact(vault, 'download')).toMatchObject({ ok: true, bytes: before.bytes });
    vault.restoreEntrySnapshot(subjectId, null);
    expect(vault.getEntrySnapshot(subjectId)).toBeNull();
  });
});

describe('R7F stale withdrawal regression', () => {
  it.each(['opportunity', 'release'] as const)(
    'keeps a real %s cascade withdrawn across stale release and artifact snapshots',
    (scope) => {
      const releases = new ReleaseStore();
      const vault = new ArtifactVaultService(releases);
      const before = storeArtifact(vault);
      const downloaded = fetchArtifact(vault, 'download');
      if (!downloaded.ok) throw new Error(downloaded.code);

      const opportunity = releases.opportunities.get(primary.opportunityId);
      const release = releases.captureReleaseSnapshot(primary.releaseId);
      if (!opportunity || !release) throw new Error('Missing synthetic backing state');
      const priorOpportunity = structuredClone(opportunity);

      if (scope === 'opportunity') {
        const result = releases.invalidateOpportunityCascade({
          actor, opportunityId: primary.opportunityId, triggerReason: 'evidence_revised', now: revokedAt,
        });
        expect(result?.backendInvalidation.allInvalidatedArtifactIds).toContain(subjectId);
      } else {
        const result = releases.revokeRelease({
          actor, releaseId: primary.releaseId, reason, now: revokedAt,
        });
        expect(result).toMatchObject({ ok: true });
        if (result.ok) expect(result.result.invalidatedArtifactIds).toContain(subjectId);
      }
      const withdrawn = readEntry(vault);
      expect(withdrawn.record.approvalStatus).toBe('invalidated');
      expect(withdrawn.revokedAt).toBe(revokedAt);

      releases.hydrateFromPersisted({ opportunities: [priorOpportunity], releases: [release] });
      for (const oldEntry of [withoutBytes(before), before]) {
        vault.hydrateFromPersisted([oldEntry], [downloaded.receipt]);
        expect.soft(readEntry(vault)).toEqual(withdrawn);
        for (const action of actions) expect.soft(fetchArtifact(vault, action)).toMatchObject(revokedResult);
        expect.soft(reopen(vault, before, downloaded.receipt.serverReleaseReceiptId))
          .toMatchObject(revokedResult);
      }
    },
  );

  it('backfills a withdrawn placeholder only with its immutable content', () => {
    const vault = makeVault();
    const full = snapshot();
    vault.hydrateFromPersisted([withoutBytes(full)], []);
    vault.invalidateByRelease(primary.releaseId, reason, revokedAt);

    const wrongBytes = Uint8Array.from(full.bytes, (byte) => byte ^ 1);
    for (const conflicting of [
      { ...full, bytes: wrongBytes },
      snapshot(subjectId, otherOpportunity, wrongBytes),
    ]) {
      vault.hydrateFromPersisted([conflicting], []);
      expect.soft(readEntry(vault)).toMatchObject({
        record: { ...full.record, approvalStatus: 'invalidated' }, bytes: emptyBytes, revokedAt,
      });
    }

    vault.hydrateFromPersisted([full], []);
    const filled = readEntry(vault);
    expect(filled).toMatchObject({
      record: { ...full.record, approvalStatus: 'invalidated' }, bytes: full.bytes, revokedAt, revocationReason: reason,
    });
    vault.hydrateFromPersisted([withoutBytes(full), { ...full, bytes: wrongBytes }], []);
    expect(readEntry(vault)).toEqual(filled);
    expect(fetchArtifact(vault, 'preview')).toMatchObject(revokedResult);
  });

  it.each(['approval', 'timestamp', 'supersession'] as const)(
    'keeps an independently terminal %s marker across hydrate',
    (marker) => {
      const before = snapshot();
      const withdrawn = structuredClone(before);
      if (marker === 'approval') withdrawn.record.approvalStatus = 'invalidated';
      if (marker === 'timestamp') {
        withdrawn.revokedAt = revokedAt;
        withdrawn.revocationReason = reason;
      }
      if (marker === 'supersession') withdrawn.supersededByArtifactId = anchorId;

      const vault = makeVault();
      vault.hydrateFromPersisted([withdrawn, withoutBytes(before)], [makeReceipt(before)]);
      expect.soft(readEntry(vault)).toEqual(withdrawn);
      expect.soft(fetchArtifact(vault, 'download')).toMatchObject(revokedResult);
      expect.soft(reopen(vault, before, receiptId)).toMatchObject(revokedResult);
    },
  );

  it('adds missing withdrawal facts without replacing facts already observed', () => {
    const vault = makeVault();
    const before = storeArtifact(vault);
    vault.invalidateByOpportunity(primary.opportunityId, reason, revokedAt);
    const withdrawn = readEntry(vault);
    vault.hydrateFromPersisted([{
      ...withoutBytes(withdrawn),
      revokedAt: now,
      revocationReason: 'another synthetic reason',
      supersededByArtifactId: anchorId,
    }], []);
    expect(readEntry(vault)).toEqual({ ...withdrawn, supersededByArtifactId: anchorId });
  });

  it('keeps a hidden withdrawn artifact hidden from an operator across an older visible snapshot', () => {
    const vault = makeVault();
    const oldVisible = snapshot();
    vault.hydrateFromPersisted([{ ...oldVisible, visibleToOperator: false }], []);
    vault.invalidateByRelease(primary.releaseId, reason, revokedAt);
    vault.hydrateFromPersisted([oldVisible], []);

    const operator: Actor = { ...actor, role: 'operator' };
    expect(fetchArtifact(vault, 'download', subjectId, operator)).toEqual(
      fetchArtifact(vault, 'download', 'art_r7f_missing', operator),
    );
    expect(fetchArtifact(vault, 'download')).toMatchObject(revokedResult);
  });

  it('matches an independent oracle across deterministic scope, reload, bytes, and access combinations', () => {
    const scopes = ['opportunity', 'release'] as const;
    const bindings = ['target', 'same-release', 'other-release', 'other-opportunity'] as const;
    const reloads = {
      'full': ['full'],
      'empty': ['empty'],
      'full-then-empty': ['full', 'empty'],
      'empty-then-full': ['empty', 'full'],
    } as const;
    const semanticCases = new Set<string>();
    const examples: string[] = [];
    let failedCases = 0;

    for (const scope of scopes) {
      for (const binding of bindings) {
        for (const [reloadOrder, frames] of Object.entries(reloads)) {
          // The five bits select business inputs. Artifact IDs stay fixed.
          for (let selection = 0; selection < 32; selection += 1) {
            const initialBytes = (selection & 1) === 0 ? 'present' : 'missing';
            const format = (selection & 2) === 0 ? 'text' : 'binary';
            const action = (selection & 4) === 0 ? 'preview' : 'download';
            const receipt = (selection & 8) === 0 ? 'present' : 'missing';
            const reopened = (selection & 16) === 0 ? 'matching' : 'changed';
            const key = JSON.stringify([scope, binding, reloadOrder, initialBytes, format, action, receipt, reopened]);
            expect(semanticCases.has(key)).toBe(false);
            semanticCases.add(key);

            const location = binding === 'other-release' ? otherRelease
              : binding === 'other-opportunity' ? otherOpportunity : primary;
            const bytes = format === 'text' ? textBytes : binaryBytes;
            const saved = snapshot(subjectId, location, bytes);
            const initial = initialBytes === 'present' ? saved : withoutBytes(saved);
            const vault = makeVault();
            vault.hydrateFromPersisted(binding === 'target' ? [initial] : [snapshot(anchorId), initial], []);
            const affected = scope === 'opportunity'
              ? vault.invalidateByOpportunity(primary.opportunityId, reason, revokedAt)
              : vault.invalidateByRelease(primary.releaseId, reason, revokedAt);

            const expectedWithdrawn = binding === 'target' || binding === 'same-release'
              || (scope === 'opportunity' && binding === 'other-release');
            let expectedHasBytes = initialBytes === 'present';
            const actualStages = [];
            const expectedStages = [];
            for (const frame of frames) {
              vault.hydrateFromPersisted(
                [frame === 'full' ? saved : withoutBytes(saved)],
                receipt === 'present' ? [makeReceipt(saved)] : [],
              );
              expectedHasBytes ||= frame === 'full';
              const state = readEntry(vault);
              actualStages.push([
                state.record.approvalStatus,
                state.revokedAt,
                state.revocationReason,
                Buffer.from(state.bytes).toString('hex'),
              ]);
              expectedStages.push([
                expectedWithdrawn ? 'invalidated' : 'approved_internal_only',
                expectedWithdrawn ? revokedAt : null,
                expectedWithdrawn ? reason : null,
                expectedHasBytes ? Buffer.from(bytes).toString('hex') : '',
              ]);
            }

            const retrieved = fetchArtifact(vault, action);
            const reopenedBytes = reopened === 'matching' ? bytes : Uint8Array.from(bytes, (byte) => byte ^ 1);
            const verified = reopen(vault, saved, receiptId, reopenedBytes);
            const expectedAffected = binding === 'target' ? [] : [anchorId];
            if (expectedWithdrawn) expectedAffected.push(subjectId);
            const actual = {
              affected: affected.filter((id) => id === anchorId || id === subjectId),
              stages: actualStages,
              fetch: retrieved.ok ? [200, Buffer.from(retrieved.bytes).toString('hex')] : [retrieved.status, retrieved.code],
              receipt: vault.getReceipt(receiptId),
              reopen: verified.ok ? [200, verified.verification.verified] : [verified.status, verified.code],
            };
            const expected = {
              affected: expectedAffected,
              stages: expectedStages,
              fetch: expectedWithdrawn ? [410, 'ARTIFACT_REVOKED_OR_SUPERSEDED']
                : expectedHasBytes ? [200, Buffer.from(bytes).toString('hex')] : [409, 'INTEGRITY_DIGEST_MISMATCH'],
              receipt: receipt === 'present' ? makeReceipt(saved) : null,
              reopen: expectedWithdrawn ? [410, 'ARTIFACT_REVOKED_OR_SUPERSEDED']
                : receipt === 'missing' ? [422, 'RECEIPT_NOT_FOUND_OR_MISMATCH'] : [200, reopened === 'matching'],
            };
            try {
              expect(actual).toEqual(expected);
            } catch (error) {
              failedCases += 1;
              if (examples.length < 3) examples.push(`${key}\n${String(error)}`);
            }
          }
        }
      }
    }
    expect(semanticCases.size).toBe(1024);
    console.info(`R7F_CASES=${semanticCases.size}`);
    expect({ failedCases, examples }).toEqual({ failedCases: 0, examples: [] });
  });
});
