/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * File-backed persistence layer around `DecisionCardService` (`plane1-isolation-and-bots`)
 * enforcing strict Commit-Before-Publish:
 * every state mutation executes on an isolated shadow clone and is atomically flushed
 * (`tmp` + `fsync` + `rename`) BEFORE live in-memory state is updated. If disk persistence
 * fails, live in-memory state remains 100% untouched (zero memory pollution / zero fake green).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DecisionCardError,
  DecisionCardService,
  type CreateDecisionCardInput,
  type DecisionCard,
  type DoubleConfirmChallenge,
  type MarkReadInput,
  type RevokeDecisionCardInput,
  type SubmitDecisionInput,
  type SubmitDecisionResult,
} from '../../plane1-isolation-and-bots/src/index.js';

export interface DecisionCardMetadata {
  readonly targetLabel?: string;
  readonly selectedOptionIds?: readonly string[];
  readonly rationale?: string | null;
  readonly confirmedStage1At?: string | null;
  readonly confirmedStage2At?: string | null;
}

export interface PersistedDecisionRecord {
  readonly card: DecisionCard;
  readonly targetLabel?: string;
  readonly selectedOptionIds?: readonly string[];
  readonly rationale?: string | null;
  readonly confirmedStage1At?: string | null;
  readonly confirmedStage2At?: string | null;
}

interface PersistedDecisionFileSchema {
  readonly schemaVersion: 1;
  readonly policyEpoch: number;
  readonly controlEpoch: number;
  readonly records: PersistedDecisionRecord[];
}

export type AtomicPersistWriter = (filePath: string, serialized: string) => void;

export interface FileBackedDecisionStoreOptions {
  readonly initialPolicyEpoch?: number;
  readonly initialControlEpoch?: number;
  /** Optional persistence writer override (used for deterministic disk-failure tests). */
  readonly persistWriter?: AtomicPersistWriter;
}

function defaultAtomicPersistWriter(filePath: string, serialized: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error on rollback
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, filePath);
  const dirFd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

interface StoreSnapshot {
  service: DecisionCardService;
  orderedIds: string[];
  metadataById: Map<string, DecisionCardMetadata>;
}

function getInternalCardsMap(
  service: DecisionCardService,
): Map<string, DecisionCard> {
  return (service as unknown as { cards: Map<string, DecisionCard> }).cards;
}

function cloneSnapshot(source: StoreSnapshot): StoreSnapshot {
  const shadowService = new DecisionCardService(
    source.service.getCurrentPolicyEpoch(),
    source.service.getCurrentControlEpoch(),
  );
  const srcCards = getInternalCardsMap(source.service);
  const dstCards = getInternalCardsMap(shadowService);
  for (const [id, card] of srcCards.entries()) {
    dstCards.set(id, { ...card });
  }
  const metadataById = new Map<string, DecisionCardMetadata>();
  for (const [id, meta] of source.metadataById.entries()) {
    metadataById.set(id, {
      ...meta,
      selectedOptionIds: meta.selectedOptionIds
        ? [...meta.selectedOptionIds]
        : undefined,
    });
  }
  return {
    service: shadowService,
    orderedIds: [...source.orderedIds],
    metadataById,
  };
}

export class FileBackedDecisionStore {
  readonly filePath: string;
  private readonly persistWriter: AtomicPersistWriter;
  private live: StoreSnapshot;

  constructor(filePath: string, options: FileBackedDecisionStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.persistWriter = options.persistWriter ?? defaultAtomicPersistWriter;

    const loaded = this.readFileIfExists();
    if (loaded) {
      const service = new DecisionCardService(
        loaded.policyEpoch,
        loaded.controlEpoch,
      );
      const cardsMap = getInternalCardsMap(service);
      const orderedIds: string[] = [];
      const metadataById = new Map<string, DecisionCardMetadata>();
      for (const rec of loaded.records) {
        cardsMap.set(rec.card.id, { ...rec.card });
        orderedIds.push(rec.card.id);
        metadataById.set(rec.card.id, {
          targetLabel: rec.targetLabel,
          selectedOptionIds: rec.selectedOptionIds
            ? [...rec.selectedOptionIds]
            : undefined,
          rationale: rec.rationale,
          confirmedStage1At: rec.confirmedStage1At,
          confirmedStage2At: rec.confirmedStage2At,
        });
      }
      this.live = { service, orderedIds, metadataById };
    } else {
      const initial: StoreSnapshot = {
        service: new DecisionCardService(
          options.initialPolicyEpoch ?? 1,
          options.initialControlEpoch ?? 1,
        ),
        orderedIds: [],
        metadataById: new Map(),
      };
      this.commitSnapshotToDisk(initial);
      this.live = initial;
    }
  }

  private readFileIfExists(): PersistedDecisionFileSchema | null {
    if (!fs.existsSync(this.filePath)) {
      return null;
    }
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedDecisionFileSchema>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.policyEpoch !== 'number' ||
      typeof parsed.controlEpoch !== 'number' ||
      !Array.isArray(parsed.records)
    ) {
      throw new DecisionCardError(
        'CORRUPT_PERSISTENCE_STORE',
        `Invalid persisted decision store format at ${this.filePath}`,
      );
    }
    return parsed as PersistedDecisionFileSchema;
  }

  private serializeSnapshot(snapshot: StoreSnapshot): string {
    const records: PersistedDecisionRecord[] = snapshot.orderedIds.map((id) => {
      const card = snapshot.service.getCard(id);
      const meta = snapshot.metadataById.get(id);
      return {
        card,
        targetLabel: meta?.targetLabel,
        selectedOptionIds: meta?.selectedOptionIds,
        rationale: meta?.rationale,
        confirmedStage1At: meta?.confirmedStage1At,
        confirmedStage2At: meta?.confirmedStage2At,
      };
    });
    const payload: PersistedDecisionFileSchema = {
      schemaVersion: 1,
      policyEpoch: snapshot.service.getCurrentPolicyEpoch(),
      controlEpoch: snapshot.service.getCurrentControlEpoch(),
      records,
    };
    return JSON.stringify(payload, null, 2) + '\n';
  }

  private commitSnapshotToDisk(snapshot: StoreSnapshot): void {
    const serialized = this.serializeSnapshot(snapshot);
    this.persistWriter(this.filePath, serialized);
  }

  /**
   * Executes `mutate` against a shadow clone, atomically commits the resulting
   * snapshot to disk, and ONLY publishes to `this.live` after disk commit succeeds.
   */
  private runCommitBeforePublish<T>(
    mutate: (shadow: StoreSnapshot) => T,
  ): T {
    const shadow = cloneSnapshot(this.live);
    const result = mutate(shadow);
    this.commitSnapshotToDisk(shadow);
    this.live = shadow;
    return result;
  }

  getCurrentPolicyEpoch(): number {
    return this.live.service.getCurrentPolicyEpoch();
  }

  getCurrentControlEpoch(): number {
    return this.live.service.getCurrentControlEpoch();
  }

  advancePolicyEpoch(nextEpoch: number, reason: string): number {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.advancePolicyEpoch(nextEpoch, reason),
    );
  }

  advanceControlEpoch(nextControlEpoch: number): number {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.advanceControlEpoch(nextControlEpoch),
    );
  }

  hasCard(cardId: string): boolean {
    return this.live.orderedIds.includes(cardId);
  }

  createCard(
    input: CreateDecisionCardInput & { readonly targetLabel?: string },
  ): DecisionCard {
    return this.runCommitBeforePublish((shadow) => {
      const card = shadow.service.createCard(input);
      shadow.orderedIds.push(card.id);
      shadow.metadataById.set(card.id, {
        targetLabel: input.targetLabel,
      });
      return card;
    });
  }

  getCard(cardId: string): DecisionCard {
    return this.live.service.getCard(cardId);
  }

  getMetadata(cardId: string): DecisionCardMetadata {
    const meta = this.live.metadataById.get(cardId);
    if (!meta) return {};
    return {
      ...meta,
      selectedOptionIds: meta.selectedOptionIds
        ? [...meta.selectedOptionIds]
        : undefined,
    };
  }

  listCards(): DecisionCard[] {
    return this.live.orderedIds.map((id) => this.live.service.getCard(id));
  }

  markRead(input: MarkReadInput): DecisionCard {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.markRead(input),
    );
  }

  initiateDoubleConfirm(cardId: string): DoubleConfirmChallenge {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.initiateDoubleConfirm(cardId),
    );
  }

  submitDecision(
    input: SubmitDecisionInput & {
      readonly selectedOptionIds?: readonly string[];
      readonly rationale?: string | null;
      readonly confirmedStage1At?: string | null;
      readonly confirmedStage2At?: string | null;
    },
  ): SubmitDecisionResult {
    return this.runCommitBeforePublish((shadow) => {
      const result = shadow.service.submitDecision(input);
      const prev = shadow.metadataById.get(input.cardId) ?? {};
      shadow.metadataById.set(input.cardId, {
        ...prev,
        selectedOptionIds: input.selectedOptionIds ?? prev.selectedOptionIds,
        rationale: input.rationale ?? prev.rationale,
        confirmedStage1At: input.confirmedStage1At ?? prev.confirmedStage1At,
        confirmedStage2At: input.confirmedStage2At ?? prev.confirmedStage2At,
      });
      return result;
    });
  }

  revokeCard(input: RevokeDecisionCardInput): DecisionCard {
    return this.runCommitBeforePublish((shadow) =>
      shadow.service.revokeCard(input),
    );
  }
}
