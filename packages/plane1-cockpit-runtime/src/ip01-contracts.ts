/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const ordinal = z.number().int().positive();

const original = z.strictObject({
  kind: z.literal('T1'),
  sourceId: id,
  sourceVersion: id,
  messageId: id,
  startOffset: z.number().int().nonnegative(),
  endOffset: ordinal,
}).refine(({ startOffset, endOffset }) => endOffset > startOffset);

const operation = z.strictObject({
  kind: z.literal('T2.operation'),
  matterId: id,
  operationId: id,
});

// Crossing into formal work carries only the explicitly approved draft identity.
const approvedDraft = z.strictObject({
  kind: z.literal('T3.approved'),
  draftId: id,
  version: ordinal,
});

const revision = z.strictObject({
  kind: z.literal('T2.revision'),
  operation,
  revision: ordinal,
  source: z.union([original, approvedDraft]),
});

const draft = z.strictObject({
  kind: z.literal('T3'),
  draftId: id,
  version: ordinal,
  source: original,
});

const decision = z.strictObject({
  kind: z.literal('T4'),
  revision,
  attemptId: id,
});

const execution = z.strictObject({
  kind: z.literal('T5.attempt'),
  decision,
  attemptId: id,
});

const sequence = z.strictObject({
  kind: z.literal('T5.sequence'),
  execution,
  sequence: ordinal,
});

const report = z.strictObject({
  kind: z.literal('T6.report'),
  execution,
  reportId: id,
  version: ordinal,
});

const reviewRound = z.strictObject({
  kind: z.literal('T6.US-079.round'),
  report,
  round: ordinal,
});

const reviewSeat = z.strictObject({
  kind: z.literal('T6.US-079.seat'),
  round: reviewRound,
  seat: z.enum(['seat-1', 'seat-2']),
});

const projection = z.strictObject({
  kind: z.literal('T7'),
  report,
  projectionId: id,
  version: ordinal,
  readOnly: z.literal(true),
});

const recoveryKey = z.discriminatedUnion('kind', [
  original, operation, revision, draft, approvedDraft, decision, execution, sequence,
  report, reviewRound, reviewSeat, projection,
]);

export type T1OriginalLocationKey = Readonly<z.infer<typeof original>>;
export type T2StableOperationKey = Readonly<z.infer<typeof operation>>;
export type T2MatterRevisionKey = Readonly<z.infer<typeof revision>>;
export type T3IndependentDraftKey = Readonly<z.infer<typeof draft>>;
export type T4DecisionAttemptKey = Readonly<z.infer<typeof decision>>;
export type T5ExecutionAttemptKey = Readonly<z.infer<typeof execution>>;
export type T5SequenceKey = Readonly<z.infer<typeof sequence>>;
export type T6InternalReportKey = Readonly<z.infer<typeof report>>;
export type T6Us079RoundKey = Readonly<z.infer<typeof reviewRound>>;
export type T6Us079SeatKey = Readonly<z.infer<typeof reviewSeat>>;
export type T7ReadOnlyProjectionKey = Readonly<z.infer<typeof projection>>;
export type Ip01RecoveryKey = Readonly<z.infer<typeof recoveryKey>>;

export function encodeIp01RecoveryKey(key: Ip01RecoveryKey): string {
  return JSON.stringify(recoveryKey.parse(key));
}

export function parseIp01RecoveryKey(encoded: string): Ip01RecoveryKey {
  return recoveryKey.parse(JSON.parse(encoded));
}

// The caller loads the last durable sequence for the T2 operation in the same
// transaction that writes the new entry. Retries keep that sequence namespace.
export function nextIp01Sequence(
  attempt: T5ExecutionAttemptKey,
  previous: T5SequenceKey | null,
): T5SequenceKey {
  if (previous && encodeIp01RecoveryKey(previous.execution.decision.revision.operation)
    !== encodeIp01RecoveryKey(attempt.decision.revision.operation)) {
    throw new Error('IP01 sequence belongs to another operation');
  }
  return sequence.parse({
    kind: 'T5.sequence',
    execution: attempt,
    sequence: (previous?.sequence ?? 0) + 1,
  });
}

const originalWording = '明早先核对报价依据。';
const t1 = Object.freeze({
  kind: 'T1', sourceId: 'conversation-01', sourceVersion: 'v1', messageId: 'message-01',
  startOffset: 0, endOffset: originalWording.length,
} satisfies T1OriginalLocationKey);
const stableOperation = Object.freeze({
  kind: 'T2.operation', matterId: 'matter-01', operationId: 'check-quote',
} satisfies T2StableOperationKey);
const revisionOne = Object.freeze({
  kind: 'T2.revision', operation: stableOperation, revision: 1, source: t1,
} satisfies T2MatterRevisionKey);
const revisionTwo = Object.freeze({ ...revisionOne, revision: 2 });
const t3 = Object.freeze({
  kind: 'T3', draftId: 'draft-01', version: 1, source: t1,
} satisfies T3IndependentDraftKey);
const t4 = Object.freeze({
  kind: 'T4', revision: revisionTwo, attemptId: 'decision-01',
} satisfies T4DecisionAttemptKey);
const firstAttempt = Object.freeze({
  kind: 'T5.attempt', decision: t4, attemptId: 'execute-01',
} satisfies T5ExecutionAttemptKey);
const secondAttempt = Object.freeze({ ...firstAttempt, attemptId: 'execute-02' });
const firstSequence = Object.freeze(nextIp01Sequence(firstAttempt, null));
const secondSequence = Object.freeze(nextIp01Sequence(secondAttempt, firstSequence));
const thirdSequence = Object.freeze(nextIp01Sequence(secondAttempt, secondSequence));
const internalReport = Object.freeze({
  kind: 'T6.report', execution: secondAttempt, reportId: 'internal-report-01', version: 1,
} satisfies T6InternalReportKey);
const round = Object.freeze({
  kind: 'T6.US-079.round', report: internalReport, round: 1,
} satisfies T6Us079RoundKey);
const seatOne = Object.freeze({ kind: 'T6.US-079.seat', round, seat: 'seat-1' } satisfies T6Us079SeatKey);
const seatTwo = Object.freeze({ ...seatOne, seat: 'seat-2' } satisfies T6Us079SeatKey);
const t7 = Object.freeze({
  kind: 'T7', report: internalReport, projectionId: 'projection-01', version: 1, readOnly: true,
} satisfies T7ReadOnlyProjectionKey);

export const IP01_FIXTURES = Object.freeze({
  originalWording,
  t1,
  t2: Object.freeze({ operation: stableOperation, revisions: Object.freeze([revisionOne, revisionTwo] as const) }),
  t3,
  t4,
  t5: Object.freeze({
    attempts: Object.freeze([firstAttempt, secondAttempt] as const),
    entries: Object.freeze([firstSequence, secondSequence, thirdSequence] as const),
  }),
  t6: Object.freeze({ report: internalReport, round, seats: Object.freeze([seatOne, seatTwo] as const) }),
  t7,
});
