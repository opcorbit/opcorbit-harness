/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * File-backed persistence layer around `DecisionCardService` (`plane1-isolation-and-bots`)
 * so `read`, `approved_persisted` + `serverReceiptId`, `policyEpoch`, `controlEpoch`,
 * and `revoked` states survive page reloads and server restarts without any synthetic data.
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

export class FileBackedDecisionStore {
  readonly filePath: string;
  private readonly service: DecisionCardService;
  private readonly metadataById = new Map<
    string,
    {
      targetLabel?: string;
      selectedOptionIds?: readonly string[];
      rationale?: string | null;
      confirmedStage1At?: string | null;
      confirmedStage2At?: string | null;
    }
  >();
  private readonly orderedIds: string[] = [];

  constructor(
    filePath: string,
    options?: {
      readonly initialPolicyEpoch?: number;
      readonly initialControlEpoch?: number;
    },
  ) {
    this.filePath = path.resolve(filePath);
    const loaded = this.readFileIfExists();
    if (loaded) {
      this.service = new DecisionCardService(
        loaded.policyEpoch,
        loaded.controlEpoch,
      );
      this.hydrateService(loaded.records);
    } else {
      this.service = new DecisionCardService(
        options?.initialPolicyEpoch ?? 1,
        options?.initialControlEpoch ?? 1,
      );
      this.flush();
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

  private hydrateService(records: readonly PersistedDecisionRecord[]): void {
    // Reconstruct internal Map of DecisionCardService using documented state transitions
    // or direct map hydration preserving exact persisted receipts, timestamps, and versions.
    const internalCards = (
      this.service as unknown as { cards: Map<string, DecisionCard> }
    ).cards;
    for (const rec of records) {
      internalCards.set(rec.card.id, { ...rec.card });
      this.orderedIds.push(rec.card.id);
      this.metadataById.set(rec.card.id, {
        targetLabel: rec.targetLabel,
        selectedOptionIds: rec.selectedOptionIds,
        rationale: rec.rationale,
        confirmedStage1At: rec.confirmedStage1At,
        confirmedStage2At: rec.confirmedStage2At,
      });
    }
  }

  private flush(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const records: PersistedDecisionRecord[] = this.orderedIds.map((id) => {
      const card = this.service.getCard(id);
      const meta = this.metadataById.get(id);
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
      policyEpoch: this.service.getCurrentPolicyEpoch(),
      controlEpoch: this.service.getCurrentControlEpoch(),
      records,
    };
    const tmpPath = `${this.filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, this.filePath);
  }

  getCurrentPolicyEpoch(): number {
    return this.service.getCurrentPolicyEpoch();
  }

  getCurrentControlEpoch(): number {
    return this.service.getCurrentControlEpoch();
  }

  advancePolicyEpoch(nextEpoch: number, reason: string): number {
    const updated = this.service.advancePolicyEpoch(nextEpoch, reason);
    this.flush();
    return updated;
  }

  advanceControlEpoch(nextControlEpoch: number): number {
    const updated = this.service.advanceControlEpoch(nextControlEpoch);
    this.flush();
    return updated;
  }

  hasCard(cardId: string): boolean {
    return this.orderedIds.includes(cardId);
  }

  createCard(
    input: CreateDecisionCardInput & { readonly targetLabel?: string },
  ): DecisionCard {
    const card = this.service.createCard(input);
    this.orderedIds.push(card.id);
    this.metadataById.set(card.id, {
      targetLabel: input.targetLabel,
    });
    this.flush();
    return card;
  }

  getCard(cardId: string): DecisionCard {
    return this.service.getCard(cardId);
  }

  getMetadata(cardId: string): {
    targetLabel?: string;
    selectedOptionIds?: readonly string[];
    rationale?: string | null;
    confirmedStage1At?: string | null;
    confirmedStage2At?: string | null;
  } {
    return this.metadataById.get(cardId) ?? {};
  }

  listCards(): DecisionCard[] {
    return this.orderedIds.map((id) => this.service.getCard(id));
  }

  markRead(input: MarkReadInput): DecisionCard {
    const card = this.service.markRead(input);
    this.flush();
    return card;
  }

  initiateDoubleConfirm(cardId: string): DoubleConfirmChallenge {
    const challenge = this.service.initiateDoubleConfirm(cardId);
    this.flush();
    return challenge;
  }

  submitDecision(
    input: SubmitDecisionInput & {
      readonly selectedOptionIds?: readonly string[];
      readonly rationale?: string | null;
      readonly confirmedStage1At?: string | null;
      readonly confirmedStage2At?: string | null;
    },
  ): SubmitDecisionResult {
    const result = this.service.submitDecision(input);
    const prev = this.metadataById.get(input.cardId) ?? {};
    this.metadataById.set(input.cardId, {
      ...prev,
      selectedOptionIds: input.selectedOptionIds ?? prev.selectedOptionIds,
      rationale: input.rationale ?? prev.rationale,
      confirmedStage1At: input.confirmedStage1At ?? prev.confirmedStage1At,
      confirmedStage2At: input.confirmedStage2At ?? prev.confirmedStage2At,
    });
    this.flush();
    return result;
  }

  revokeCard(input: RevokeDecisionCardInput): DecisionCard {
    const card = this.service.revokeCard(input);
    this.flush();
    return card;
  }
}
