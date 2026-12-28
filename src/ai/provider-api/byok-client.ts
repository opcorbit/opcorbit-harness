import { ExecutionModePolicySchema } from '@contracts/identity';
import {
  validateByokSseRawCapture,
  type ValidatedRawCaptureResult,
} from './raw-validator';
import {
  emitBytesWithRevocationGuard,
  type AuthorizationDestination,
  type AuthorizationPurpose,
  type SyncRevocationChecker,
  type TicketEgressGuard,
} from './ticket-egress';
import type { OneTimeExecutionTicket } from '@contracts/executor-ipc';

export interface ByokRawTransportRequest {
  endpointUrl: string;
  headers: Record<string, string>;
  bodyBytes: Uint8Array;
  abortSignal?: AbortSignal;
}

export type ByokRawTransport = (
  req: ByokRawTransportRequest,
) => Promise<Uint8Array>;

export interface ByokEgressCallOptions {
  endpointUrl: string;
  apiKey: string;
  model: string;
  requestBody: Record<string, unknown>;
  tenantId: string;
  runId: string;
  operationId: string;
  targetResourceId: string;
  evidenceVersion: number;
  purpose: AuthorizationPurpose;
  destination: AuthorizationDestination;
  policyEpoch: number;
  controlEpoch: number;
  approvalRef: string;
  expectedToolName?: string;
  allowedToolNames?: readonly string[];
  checkRevocationSync: SyncRevocationChecker;
  ticketGuard: TicketEgressGuard;
  abortSignal?: AbortSignal;
  transport?: ByokRawTransport;
}

export interface ByokEgressCallResult {
  executionMode: 'byok';
  validated: ValidatedRawCaptureResult;
  issuedTickets: Readonly<OneTimeExecutionTicket>[];
  bytesSent: number;
}

async function defaultFetchRawTransport(
  req: ByokRawTransportRequest,
): Promise<Uint8Array> {
  const response = await fetch(req.endpointUrl, {
    method: 'POST',
    headers: req.headers,
    body: Buffer.from(req.bodyBytes),
    signal: req.abortSignal,
  });
  if (!response.ok) {
    throw new Error(`BYOK provider returned HTTP ${response.status}`);
  }
  const arrBuf = await response.arrayBuffer();
  return new Uint8Array(arrBuf);
}

/**
 * Formal Enterprise BYOK Client (Role K1 · US-021 · G02 + C01).
 * - Never degrades raw provider capture or falls back silently to BYOS / N1X.
 * - Executes synchronous C01 revocation guard immediately prior to outbound write.
 * - Captures raw SSE bytes BEFORE SDK parsing and issues immutable one-time tickets.
 */
export async function executeByokRawEgressCall(
  options: ByokEgressCallOptions,
): Promise<ByokEgressCallResult> {
  // Enforce formal BYOK policy contract
  ExecutionModePolicySchema.parse({
    executionMode: 'byok',
    internalSelfUseNotice: null,
    retryInterceptionSupported: true,
    rawProviderCaptureRequired: true,
    externalCustomerDeliveryBlocked: false,
    explicitReauthRequiredOnSwitch: true,
    silentFallbackForbidden: true,
  });

  const bodyBytes = new TextEncoder().encode(
    JSON.stringify({
      ...options.requestBody,
      model: options.model,
      stream: true,
    }),
  );

  let emittedBytes: Uint8Array | null = null;
  const bytesSent = emitBytesWithRevocationGuard(
    bodyBytes,
    options.checkRevocationSync,
    (bytes) => {
      emittedBytes = bytes;
    },
  );

  if (!emittedBytes) {
    throw new Error('BYOK outbound payload was not emitted');
  }

  if (options.abortSignal?.aborted) {
    const abortErr = new Error('BYOK outbound call aborted by client signal');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const transport = options.transport ?? defaultFetchRawTransport;
  const rawResponseBytes = await transport({
    endpointUrl: options.endpointUrl,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${options.apiKey}`,
      accept: 'text/event-stream',
    },
    bodyBytes: emittedBytes,
    abortSignal: options.abortSignal,
  });

  // Pre-SDK raw byte validation (G02)
  const validated = validateByokSseRawCapture(rawResponseBytes, {
    expectedToolName: options.expectedToolName,
    allowedToolNames: options.allowedToolNames,
  });

  const issuedTickets: Readonly<OneTimeExecutionTicket>[] = [];
  for (let i = 0; i < validated.toolCalls.length; i += 1) {
    const tc = validated.toolCalls[i];
    if (!tc) continue;
    const perCallOperationId =
      validated.toolCalls.length === 1
        ? options.operationId
        : `${options.operationId}:tc${i}`;
    const perCallCapture =
      validated.toolCalls.length === 1
        ? validated.rawCapture
        : {
            ...validated.rawCapture,
            canonicalArgsSha256: tc.canonicalArgsSha256,
          };
    const ticket = options.ticketGuard.issueTicket({
      tenantId: options.tenantId,
      runId: options.runId,
      callId: tc.callId,
      operationId: perCallOperationId,
      toolName: tc.toolName,
      targetResourceId: options.targetResourceId,
      evidenceVersion: options.evidenceVersion,
      purpose: options.purpose,
      destination: options.destination,
      policyEpoch: options.policyEpoch,
      controlEpoch: options.controlEpoch,
      approvalRef: options.approvalRef,
      rawCapture: perCallCapture,
    });
    issuedTickets.push(ticket);
  }

  return {
    executionMode: 'byok',
    validated,
    issuedTickets,
    bytesSent,
  };
}
